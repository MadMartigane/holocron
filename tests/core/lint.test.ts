import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { formatLintReport } from "../../src/core/lint.ts";
import { maintain } from "../../src/core/maintenance.ts";
import { createTempMemory, removeTempMemory } from "../helpers/temp-memory.ts";

// Ported from holocron.test.ts:332-440 ("holocron lint");
// assertions unchanged, except `result.problems[0]?.message` in the second
// test: the strict tsconfig (noUncheckedIndexedAccess) types an indexed access
// as possibly undefined. Tests use only temporary memory directories; no test
// claims reliable inter-process concurrency.

const TODAY = "2026-11-25";
const FORMAT = "---\nholocron-format: 1\n---\n";

const createdDirectories: string[] = [];

afterAll(async () => {
	await Promise.all(
		createdDirectories.map((directory) => removeTempMemory(directory)),
	);
});

/** A memory directory holding the given relative files. */
async function memoryWith(
	files: Readonly<Record<string, string>>,
): Promise<string> {
	const directory = await createTempMemory();
	createdDirectories.push(directory);
	for (const [name, content] of Object.entries(files)) {
		await mkdir(join(directory, dirname(name)), { recursive: true });
		await writeFile(join(directory, name), content, "utf8");
	}
	return directory;
}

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
		expect(
			result.problems.map(({ path, rule }) => `${path} ${rule}`).sort(),
		).toEqual([
			"KNOWLEDGE.md HL4",
			"RFC_A.md HL6",
			"RFC_B.md HL2",
			"RFC_B.md HL3",
			"TODO.md HL5",
		]);
		expect(result.checked).toBe(6);
		const index = (await readFile(join(directory, "INDEX.md"), "utf8")).split(
			"\n",
		);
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
		expect(
			result.repaired.map(({ path, rule }) => `${path} ${rule}`).sort(),
		).toEqual([
			"KNOWLEDGE.md HL1",
			"KNOWLEDGE.md HL4",
			"Note.md HL6",
			"TODO.md HL5",
		]);
		expect(result.problems.map(({ path, rule }) => `${path} ${rule}`)).toEqual([
			"Note.md HL6",
		]);
		expect(result.problems[0]?.message).toBe("unresolved link [[sub/Missing]]");
		expect(await readFile(join(directory, "KNOWLEDGE.md"), "utf8")).toBe(
			"---\nholocron-format: 1\n---\n\n# KNOWLEDGE\n\n## Entries\n\n### Topic\n- **Decision**: Keep\n- **Date**: 2026-11-27\n",
		);
		expect(await readFile(join(directory, "TODO.md"), "utf8")).toContain(
			"- **Date**: 2026-11-27\n",
		);
		expect(await readFile(join(directory, "Note.md"), "utf8")).toContain(
			"See [[Target]] and [[sub/Missing]].",
		);
	});

	test("two files sharing a name in different folders both get HL7", async () => {
		const directory = await memoryWith({
			"Note.md": "# one\n",
			"sub/note.md": "# two\n",
		});
		const { problems } = await maintain(directory);
		const duplicates = problems
			.filter((problem) => problem.rule === "HL7")
			.map((problem) => `${problem.path}: ${problem.message}`)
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
		expect(problems.map(({ path, rule }) => `${path} ${rule}`)).toEqual([
			"Memo.md HL3",
		]);
	});

	test("a handoff or review file in memory is reported as temporary", async () => {
		const note = FORMAT.replace(
			"---\n",
			"---\ntype: decision\ndescription: Temp\n",
		);
		const directory = await memoryWith({
			"HANDOFF_X.md": note,
			"REVIEW_Y.md": note,
			"Keep.md": note,
		});
		const { problems } = await maintain(directory);
		expect(
			problems
				.filter((problem) => problem.rule === "HL8")
				.map((problem) => problem.path)
				.sort(),
		).toEqual(["HANDOFF_X.md", "REVIEW_Y.md"]);
	});

	test("a legacy INDEX.md without holocron-format is left byte-identical", async () => {
		const legacyIndex = "# INDEX\n\n- [[A]] — an old line\n";
		const directory = await memoryWith({
			"INDEX.md": legacyIndex,
			"A.md":
				"---\nholocron-format: 1\ntype: guide\ndescription: Note A\n---\n",
		});
		await maintain(directory);
		expect(await readFile(join(directory, "INDEX.md"), "utf8")).toBe(
			legacyIndex,
		);
	});

	test("the report lists the repaired, then the decisions, then the summary", () => {
		const finding = {
			path: "A.md",
			line: 1,
			rule: "HL1" as const,
			message: "added",
		};
		expect(
			formatLintReport({ repaired: [finding], problems: [], checked: 2 }),
		).toBe(
			"repaired:\nA.md:1 HL1 added\nneeds decision:\nnone\nholocron lint: 1 repaired, 0 need a decision, 2 file(s) checked.",
		);
	});

	test("fenced code blocks are ignored by repairDates, entryBlocks and entry lint checks", async () => {
		const knowledge = [
			"---",
			"holocron-format: 1",
			"---",
			"",
			"# KNOWLEDGE",
			"",
			"## Entries",
			"",
			"### Valid topic",
			"- **Decision**: Keep it",
			`- **Date**: ${TODAY}`,
			"",
			"```markdown",
			"### Fake heading inside fence",
			"- **Decision**: Example",
			"- **Date**: 2026-11-27 (should not be touched)",
			"```",
			"",
		].join("\n");
		const todo = [
			"---",
			"holocron-format: 1",
			"---",
			"",
			"# TODO",
			"",
			"## Sujets",
			"",
			"### Open item",
			`- **Date**: ${TODAY}`,
			"",
			"```markdown",
			"### Fake TODO inside fence",
			"- **Date**: 2026-11-27 extra",
			"```",
			"",
		].join("\n");
		const directory = await memoryWith({
			"KNOWLEDGE.md": knowledge,
			"TODO.md": todo,
		});
		const result = await maintain(directory);
		expect(result.repaired).toEqual([]);
		expect(result.problems).toEqual([]);
		expect(await readFile(join(directory, "KNOWLEDGE.md"), "utf8")).toBe(
			knowledge,
		);
		expect(await readFile(join(directory, "TODO.md"), "utf8")).toBe(todo);
	});
});
