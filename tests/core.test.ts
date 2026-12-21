import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
	applyWrite,
	assertWritableFormat,
	buildIndex,
	clipLine,
	enqueueWrite,
	fitIndex,
	formatLintReport,
	INDEX_LINE_MAX_CHARS,
	INDEX_MAX_BYTES,
	INDEX_MAX_LINES,
	maintain,
	messageTokens,
	promptScope,
	removeEntry,
	replaceEntry,
	templateFor,
	todoIndexLines,
	todoSections,
	writeFileAtomic,
} from "../src/index.ts";
import { createTempDirTracker } from "./helpers.ts";

const CONCURRENT_APPENDS = 20;
const TODAY = "2026-11-25";
const FORMAT = "---\nholocron-format: 1\n---\n";

const { makeTempDir, cleanup } = createTempDirTracker();

afterAll(cleanup);

/** A memory directory holding the given relative files. */
async function memoryWith(files: Readonly<Record<string, string>>): Promise<string> {
	const directory = await makeTempDir();
	for (const [name, content] of Object.entries(files)) {
		await mkdir(join(directory, dirname(name)), { recursive: true });
		await writeFile(join(directory, name), content, "utf8");
	}
	return directory;
}

describe("holocron write queue", () => {
	let directory = "";

	beforeAll(async () => {
		directory = await memoryWith({});
	});

	test("concurrent queued appends lose no line", async () => {
		const file = join(directory, "shared.md");
		await writeFile(file, "", "utf8");
		const appends = Array.from({ length: CONCURRENT_APPENDS }, (_, index) =>
			enqueueWrite(async () => {
				const current = await readFile(file, "utf8");
				await writeFileAtomic(file, `${current}line ${index}\n`);
			}),
		);
		await Promise.all(appends);
		const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
		expect(lines.length).toBe(CONCURRENT_APPENDS);
		expect(new Set(lines).size).toBe(CONCURRENT_APPENDS);
	});

	test("a failed job rejects alone and the next job still runs", async () => {
		const failing = enqueueWrite(async () => {
			throw new Error("boom");
		});
		const following = enqueueWrite(async () => "ran");
		await expect(failing).rejects.toThrow("boom");
		expect(await following).toBe("ran");
	});

	test("writeFileAtomic leaves no temp file behind", async () => {
		const file = join(directory, "atomic.md");
		await writeFileAtomic(file, "content\n");
		const names = await readdir(directory);
		expect(names.some(name => name.endsWith(".tmp"))).toBe(false);
		expect(await readFile(file, "utf8")).toBe("content\n");
	});
});

describe("holocron TODO parsing", () => {
	test("a section heading is never listed as an entry", () => {
		const text = applyWrite(
			"TODO",
			"# TODO\n\n## Sujets\n",
			{ entry: `### A\n- **Date**: ${TODAY}`, section: "## Sujets" },
		);
		expect(todoIndexLines(text.split("\n"))).toEqual(["- A"]);
	});

	test("a level-3 entry under a level-2 heading is listed", () => {
		const lines = `## X\n\n### Y\n- **Date**: ${TODAY}\n`.split("\n");
		expect(todoIndexLines(lines)).toEqual(["- Y"]);
	});

	test("level-2 headings are the sections of TODO.md", () => {
		const lines = `## Sujets\n\n### A\n- **Date**: ${TODAY}\n`.split("\n");
		expect(todoSections(lines)).toEqual(["## Sujets"]);
	});

	test("a bare section title is refused and the valid sections are listed", () => {
		expect(() =>
			applyWrite("TODO", "# TODO\n\n## Sujets\n", { entry: `### A\n- **Date**: ${TODAY}`, section: "Sujets" }),
		).toThrow("sections: ## Sujets");
	});
});

describe("holocron message tokens", () => {
	test("an unquoted path loses its trailing full stop and is a whole token", () => {
		const tokens = messageTokens("mon dossier est /Users/me/notes/mem.");
		expect(tokens).toContain("/Users/me/notes/mem");
		expect(tokens).not.toContain("/Users/me");
	});

	test("a quoted path keeps its spaces", () => {
		expect(messageTokens('dossier "/Users/me/My Notes"')).toContain("/Users/me/My Notes");
	});
});

describe("holocron index scope and behaviour", () => {
	const KNOWLEDGE_HEADING = "## KNOWLEDGE (entries)";
	const BEHAVIOUR_HEADING = "## Agent behaviour (apply in every session)";
	const KNOWLEDGE_TEXT = [
		"# KNOWLEDGE",
		"",
		"## Entries",
		"",
		"### Wp rule",
		"- **Scope**: wp",
		"- **Decision**: Wp decision",
		`- **Date**: ${TODAY}`,
		"",
		"### Pof rule",
		"- **Scope**: pof",
		"- **Decision**: Pof decision",
		`- **Date**: ${TODAY}`,
		"",
		"### Cross cutting",
		"- **Scope**: all",
		"- **Decision**: Everywhere",
		`- **Date**: ${TODAY}`,
		"",
		"### Be brief",
		"- **Category**: behaviour",
		"- **Decision**: Answer briefly",
		`- **Date**: ${TODAY}`,
		"",
	].join("\n");

	let memoryDirectory = "";

	beforeAll(async () => {
		memoryDirectory = await memoryWith({ "KNOWLEDGE.md": KNOWLEDGE_TEXT });
	});

	/**
	 * The lines of the index under `heading`, up to the next `## ` heading, blank lines left out.
	 * Throws when the heading is missing, so a renamed heading fails the test instead of passing it.
	 */
	function sectionLines(index: string, heading: string): string[] {
		const lines = index.split("\n");
		const start = lines.indexOf(heading);
		if (start < 0) throw new Error(`index has no "${heading}" heading:\n${index}`);
		const following = lines.slice(start + 1);
		const end = following.findIndex(line => line.startsWith("## "));
		return following.slice(0, end < 0 ? undefined : end).filter(line => line !== "");
	}

	test("a known #tag in the prompt is the current scope and ranks its entries first", async () => {
		const index = await buildIndex(memoryDirectory, "fix the bug #pof please");
		expect(index).toContain("Current scope: pof");
		expect(sectionLines(index, KNOWLEDGE_HEADING)[0]).toBe("- Pof rule [pof] — Pof decision");
	});

	test("a prompt without a known tag keeps file order and names no scope", async () => {
		const index = await buildIndex(memoryDirectory, "no tag here #123");
		expect(index).toContain("Current scope: none");
		expect(index).toContain("Scopes: pof, wp");
		expect(sectionLines(index, KNOWLEDGE_HEADING)).toEqual([
			"- Wp rule [wp] — Wp decision",
			"- Pof rule [pof] — Pof decision",
			"- Cross cutting [all] — Everywhere",
		]);
	});

	test("a behaviour entry is listed under the behaviour section and not under KNOWLEDGE", async () => {
		const index = await buildIndex(memoryDirectory, "fix the bug #pof please");
		expect(sectionLines(index, BEHAVIOUR_HEADING)).toEqual(["- Be brief — Answer briefly"]);
		expect(sectionLines(index, KNOWLEDGE_HEADING).join("\n")).not.toContain("Be brief");
	});

	test("the index holds no LOG section and lists TODO entry headings", async () => {
		const directory = await memoryWith({
			"KNOWLEDGE.md": KNOWLEDGE_TEXT,
			"TODO.md": `# TODO\n\n## Sujets\n\n### Open item\n- **Date**: ${TODAY}\n`,
		});
		const index = await buildIndex(directory, "no tag");
		expect(index).not.toContain("## LOG");
		expect(sectionLines(index, "## TODO (entries)")).toEqual(["- Open item"]);
	});

	test("promptScope takes the first known tag and skips unknown ones", () => {
		expect(promptScope("#unknown and #wp", ["pof", "wp"])).toBe("wp");
	});
});

describe("holocron index budget", () => {
	test("clipLine truncates lines longer than INDEX_LINE_MAX_CHARS", () => {
		const short = "short line";
		expect(clipLine(short)).toBe(short);

		const long = "a".repeat(INDEX_LINE_MAX_CHARS + 50);
		const clipped = clipLine(long);
		expect(Array.from(clipped).length).toBe(INDEX_LINE_MAX_CHARS);
		expect(clipped.endsWith("…")).toBe(true);
	});

	test("fitIndex truncates when body exceeds INDEX_MAX_LINES and notes omitted count", () => {
		const header = ["# holocron", ""];
		const footer = ["## Read on demand", "- KNOWLEDGE.md"];
		const body = Array.from({ length: INDEX_MAX_LINES + 25 }, (_, i) => `- Entry ${i}`);
		const fitted = fitIndex(header, body, footer);
		expect(fitted.length).toBeLessThanOrEqual(INDEX_MAX_LINES);
		const keptCount = fitted.filter(line => line.startsWith("- Entry ")).length;
		const expectedOmitted = body.length - keptCount;
		expect(fitted).toContain(`- … ${expectedOmitted} more lines omitted: read the files below`);
		expect(fitted.slice(0, header.length)).toEqual(header);
		expect(fitted.slice(-footer.length)).toEqual(footer);
	});

	test("fitIndex truncates when UTF-8 byte size exceeds INDEX_MAX_BYTES", () => {
		const header = ["# holocron", ""];
		const footer = ["## Read on demand", "- KNOWLEDGE.md"];
		const body = Array.from({ length: 120 }, (_, i) => `- ${i} ${"é".repeat(160)}`);
		expect(Buffer.byteLength([...header, ...body, ...footer].join("\n"), "utf8")).toBeGreaterThan(INDEX_MAX_BYTES);
		const fitted = fitIndex(header, body, footer);
		expect(Buffer.byteLength(fitted.join("\n"), "utf8")).toBeLessThanOrEqual(INDEX_MAX_BYTES);
		const keptCount = fitted.filter(line => line.startsWith("- ") && !line.startsWith("- … ")).length;
		expect(fitted).toContain(`- … ${body.length - keptCount} more lines omitted: read the files below`);
	});
});

describe("holocron format version", () => {
	test("a new file starts with the frontmatter that declares the format", () => {
		const template = templateFor("TODO");
		expect(template.startsWith("---\nholocron-format: 1\n---\n\n# TODO")).toBe(true);
		expect(template.endsWith("## Sujets\n")).toBe(true);
	});

	test("a file declaring another format is refused; a legacy or current file is accepted", () => {
		expect(() => assertWritableFormat("TODO.md", "---\nholocron-format: 2\n---\n# TODO\n")).toThrow(
			'declares holocron-format "2"',
		);
		expect(() => assertWritableFormat("TODO.md", "---\nholocron-format: 1\n---\n# TODO\n")).not.toThrow();
		expect(() => assertWritableFormat("TODO.md", "# TODO\n")).not.toThrow();
	});
});

describe("holocron KNOWLEDGE validation", () => {
	const VALID_LINES = ["### Topic", "- **Decision**: Keep it", `- **Date**: ${TODAY}`];
	const addKnowledge = (entry: string) => () => applyWrite("KNOWLEDGE", "# KNOWLEDGE\n", { entry });

	test("a valid entry with an allowed category and scope is accepted", () => {
		const entry = [...VALID_LINES, "- **Category**: behaviour", "- **Scope**: pof"].join("\n");
		expect(addKnowledge(entry)).not.toThrow();
	});

	test("a category outside the five values is refused", () => {
		const entry = [...VALID_LINES, "- **Category**: rule"].join("\n");
		expect(addKnowledge(entry)).toThrow(
			'"- **Category**:" must be one of decision, fact, principle, pitfall, behaviour',
		);
	});

	test("a scope that is not a lowercase tag is refused", () => {
		const entry = [...VALID_LINES, "- **Scope**: POF"].join("\n");
		expect(addKnowledge(entry)).toThrow('"- **Scope**:" must be one scope tag');
	});

	test("an entry without a Date line is refused", () => {
		const entry = "### Topic\n- **Decision**: Keep it";
		expect(addKnowledge(entry)).toThrow('it needs a "- **Date**: YYYY-MM-DD" line');
	});

	test("a topic that another entry already holds is refused, and the refusal names the edit tool", () => {
		const text = `# KNOWLEDGE\n\n## Entries\n\n### Topic\n- **Decision**: Old\n- **Date**: ${TODAY}\n`;
		const entry = VALID_LINES.join("\n");
		expect(() => applyWrite("KNOWLEDGE", text, { entry })).toThrow("holocron_edit");
	});
});

describe("holocron TODO entry format", () => {
	test("a new entry starts with a ### heading", () => {
		const entry = `## A\n- **Date**: ${TODAY}`;
		expect(() => applyWrite("TODO", "# TODO\n\n## Sujets\n", { entry, section: "## Sujets" })).toThrow(
			'starts with a "### <title>" heading',
		);
	});

	test("a new entry without a Date line is refused", () => {
		const entry = "### A\n- **Status**: Open";
		expect(() => applyWrite("TODO", "# TODO\n\n## Sujets\n", { entry, section: "## Sujets" })).toThrow(
			'"- **Date**: YYYY-MM-DD" line',
		);
	});

	test("an entry with a Date line is accepted under its section", () => {
		const entry = `### A\n- **Date**: ${TODAY}\n\nContext.`;
		const text = applyWrite("TODO", "# TODO\n\n## Sujets\n", { entry, section: "## Sujets" });
		expect(todoIndexLines(text.split("\n"))).toEqual(["- A"]);
	});
});

describe("holocron entry edit and removal", () => {
	const TODO_TEXT = `# TODO\n\n## Sujets\n\n### A\n- **Date**: ${TODAY}\n\n### B\n- **Date**: ${TODAY}\n`;
	const KNOWLEDGE_TEXT = `# KNOWLEDGE\n\n## Entries\n\n### A\n- **Decision**: x\n- **Date**: ${TODAY}\n\n### B\n- **Decision**: y\n- **Date**: ${TODAY}\n`;

	test("replaceEntry rewrites the entry in its place and keeps the blank line after it", () => {
		const text = replaceEntry(TODO_TEXT, "TODO", "### A", `### A2\n- **Date**: ${TODAY}`);
		expect(text).toBe(`# TODO\n\n## Sujets\n\n### A2\n- **Date**: ${TODAY}\n\n### B\n- **Date**: ${TODAY}\n`);
	});

	test("replaceEntry may keep the topic of the KNOWLEDGE entry it replaces", () => {
		const entry = `### A\n- **Decision**: new\n- **Date**: ${TODAY}`;
		expect(replaceEntry(KNOWLEDGE_TEXT, "KNOWLEDGE", "### A", entry)).toContain("- **Decision**: new");
	});

	test("replaceEntry refuses a KNOWLEDGE topic that another entry holds", () => {
		const entry = `### B\n- **Decision**: z\n- **Date**: ${TODAY}`;
		expect(() => replaceEntry(KNOWLEDGE_TEXT, "KNOWLEDGE", "### A", entry)).toThrow("already exists");
	});

	test("replaceEntry refuses an entry that breaks the TODO format", () => {
		expect(() => replaceEntry(TODO_TEXT, "TODO", "### A", "### A\n- **Status**: Open")).toThrow(
			'"- **Date**: YYYY-MM-DD" line',
		);
	});

	test("removeEntry deletes one entry and leaves the others as they were", () => {
		expect(removeEntry(KNOWLEDGE_TEXT, "KNOWLEDGE", "### A")).toBe(
			`# KNOWLEDGE\n\n## Entries\n\n### B\n- **Decision**: y\n- **Date**: ${TODAY}\n`,
		);
	});

	test("removeEntry refuses a heading that no entry carries", () => {
		expect(() => removeEntry(TODO_TEXT, "TODO", "### Missing")).toThrow('entry "### Missing" not found');
	});

	test("removeEntry refuses a heading that two entries share", () => {
		const text = `# TODO\n\n### A\n- **Date**: ${TODAY}\n\n### A\n- **Date**: ${TODAY}\n`;
		expect(() => removeEntry(text, "TODO", "### A")).toThrow("have the heading");
	});
});

describe("holocron GLOSSARY rows", () => {
	test("a row is appended to the last table of the file", () => {
		const text = applyWrite("GLOSSARY", "# GLOSSARY\n\n| term | def | | src |\n", { entry: "| x | y | | z |" });
		expect(text).toBe("# GLOSSARY\n\n| term | def | | src |\n| x | y | | z |\n");
	});

	test("a row that is not one table row is refused", () => {
		expect(() => applyWrite("GLOSSARY", "# GLOSSARY\n", { entry: "not a row" })).toThrow("table row");
	});
});

describe("holocron lint", () => {
	test("maintain lists what needs a decision and repairs nothing", async () => {
		const directory = await memoryWith({
			"KNOWLEDGE.md": `${FORMAT}\n# KNOWLEDGE\n\n## Entries\n\n### Rule topic\n- **Decision**: Keep it\n- **Date**: ${TODAY}\n- **Category**: rule\n`,
			"TODO.md": `${FORMAT}\n# TODO\n\n## Sujets\n\n### Entry\n`,
			"GLOSSARY.md": `${FORMAT}\n# GLOSSARY\n`,
			"RFC_A.md": [
				"---",
				"holocron-format: 1",
				"type: reference",
				"description: Alpha note",
				"---",
				"",
				"See [[MISSING]], [[RFC_B|label]] and ![[pic.png]].",
				"",
				"```",
				"[[IGNORED]]",
				"```",
				"",
			].join("\n"),
			"RFC_B.md": `${FORMAT}\n# RFC B\n`,
			"pic.png": "not really an image",
		});
		const result = await maintain(directory);
		expect(result.repaired).toEqual([]);
		expect(result.problems.map(({ path, rule }) => `${path} ${rule}`).sort()).toEqual([
			"KNOWLEDGE.md HL4",
			"RFC_A.md HL6",
			"RFC_B.md HL2",
			"RFC_B.md HL3",
			"TODO.md HL5",
		]);
		expect(result.checked).toBe(6);
		const index = (await readFile(join(directory, "INDEX.md"), "utf8")).split("\n");
		expect(index).toContain("- [[RFC_A]] — Alpha note");
		expect(index).toContain("- [[RFC_B]] — (no description)");
	});

	test("maintain repairs a missing format, a date suffix and a path-form link with one certain correction", async () => {
		const directory = await memoryWith({
			"KNOWLEDGE.md": `# KNOWLEDGE\n\n## Entries\n\n### Topic\n- **Decision**: Keep\n- **Date**: 2026-11-27 (jeudi)\n`,
			"TODO.md": `${FORMAT}\n# TODO\n\n## Sujets\n\n### Entry\n- **Date**: 2026-11-27 extra\n`,
			"Note.md": `${FORMAT.replace("---\n", "---\ntype: guide\ndescription: Note\n")}\nSee [[sub/Target]] and [[sub/Missing]].\n`,
			"sub/Target.md": `${FORMAT.replace("---\n", "---\ntype: guide\ndescription: Target\n")}`,
		});
		const result = await maintain(directory);
		expect(result.repaired.map(({ path, rule }) => `${path} ${rule}`).sort()).toEqual([
			"KNOWLEDGE.md HL1",
			"KNOWLEDGE.md HL4",
			"Note.md HL6",
			"TODO.md HL5",
		]);
		expect(result.problems.map(({ path, rule }) => `${path} ${rule}`)).toEqual(["Note.md HL6"]);
		expect(result.problems[0].message).toBe("unresolved link [[sub/Missing]]");
		expect(await readFile(join(directory, "KNOWLEDGE.md"), "utf8")).toBe(
			"---\nholocron-format: 1\n---\n\n# KNOWLEDGE\n\n## Entries\n\n### Topic\n- **Decision**: Keep\n- **Date**: 2026-11-27\n",
		);
		expect(await readFile(join(directory, "TODO.md"), "utf8")).toContain("- **Date**: 2026-11-27\n");
		expect(await readFile(join(directory, "Note.md"), "utf8")).toContain("See [[Target]] and [[sub/Missing]].");
	});

	test("two files sharing a name in different folders both get HL7", async () => {
		const directory = await memoryWith({ "Note.md": "# one\n", "sub/note.md": "# two\n" });
		const { problems } = await maintain(directory);
		const duplicates = problems
			.filter(problem => problem.rule === "HL7")
			.map(problem => `${problem.path}: ${problem.message}`)
			.sort();
		expect(duplicates).toEqual([
			"Note.md: duplicate file name, also at sub/note.md",
			"sub/note.md: duplicate file name, also at Note.md",
		]);
	});

	test("a note with a type outside the five values is reported", async () => {
		const directory = await memoryWith({
			"Memo.md": `${FORMAT.replace("---\n", "---\ntype: memo\ndescription: Memo\n")}\n# Memo\n`,
		});
		const { problems } = await maintain(directory);
		expect(problems.map(({ path, rule }) => `${path} ${rule}`)).toEqual(["Memo.md HL3"]);
	});

	test("a handoff or review file in memory is reported as temporary", async () => {
		const note = FORMAT.replace("---\n", "---\ntype: decision\ndescription: Temp\n");
		const directory = await memoryWith({ "HANDOFF_X.md": note, "REVIEW_Y.md": note, "Keep.md": note });
		const { problems } = await maintain(directory);
		expect(problems.filter(problem => problem.rule === "HL8").map(problem => problem.path).sort()).toEqual([
			"HANDOFF_X.md",
			"REVIEW_Y.md",
		]);
	});

	test("a legacy INDEX.md without holocron-format is left byte-identical", async () => {
		const legacyIndex = "# INDEX\n\n- [[A]] — an old line\n";
		const directory = await memoryWith({
			"INDEX.md": legacyIndex,
			"A.md": "---\nholocron-format: 1\ntype: guide\ndescription: Note A\n---\n",
		});
		await maintain(directory);
		expect(await readFile(join(directory, "INDEX.md"), "utf8")).toBe(legacyIndex);
	});

	test("repairDates leaves date suffixes inside fenced code blocks untouched", async () => {
		const content = [
			"---",
			"holocron-format: 1",
			"---",
			"",
			"# KNOWLEDGE",
			"",
			"## Entries",
			"",
			"### Example",
			`- **Date**: ${TODAY}`,
			"- **Decision**: Preserve fenced examples.",
			"",
			"```markdown",
			"- **Date**: 2026-11-27 (jeudi)",
			"```",
			"",
		].join("\n");
		const directory = await memoryWith({ "KNOWLEDGE.md": content });
		const result = await maintain(directory);
		expect(result.repaired).toEqual([]);
		expect(await readFile(join(directory, "KNOWLEDGE.md"), "utf8")).toBe(content);
	});

	test("the report lists the repaired, then the decisions, then the summary", () => {
		const finding = { path: "A.md", line: 1, rule: "HL1" as const, message: "added" };
		expect(formatLintReport({ repaired: [finding], problems: [], checked: 2 })).toBe(
			"repaired:\nA.md:1 HL1 added\nneeds decision:\nnone\nholocron lint: 1 repaired, 0 need a decision, 2 file(s) checked.",
		);
	});
});
