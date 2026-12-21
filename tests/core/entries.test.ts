import { describe, expect, test } from "bun:test";
import {
	applyWrite,
	removeEntry,
	replaceEntry,
	todoIndexLines,
	todoSections,
} from "../../src/core/entries.ts";

// Ported from holocron.test.ts:83-109 (TODO parsing), 225-257 (KNOWLEDGE validation),
// 258-279 (TODO entry format), 280-320 (entry edit and removal) and 321-331
// (GLOSSARY rows); assertions unchanged except the one documented
// harness-name substitution below.
const TODAY = "2026-11-25";

describe("holocron TODO parsing", () => {
	test("a section heading is never listed as an entry", () => {
		const text = applyWrite("TODO", "# TODO\n\n## Sujets\n", {
			entry: `### A\n- **Date**: ${TODAY}`,
			section: "## Sujets",
		});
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
			applyWrite("TODO", "# TODO\n\n## Sujets\n", {
				entry: `### A\n- **Date**: ${TODAY}`,
				section: "Sujets",
			}),
		).toThrow("sections: ## Sujets");
	});
});

describe("holocron KNOWLEDGE validation", () => {
	const VALID_LINES = [
		"### Topic",
		"- **Decision**: Keep it",
		`- **Date**: ${TODAY}`,
	];
	const addKnowledge = (entry: string) => () =>
		applyWrite("KNOWLEDGE", "# KNOWLEDGE\n", { entry });

	test("a valid entry with an allowed category and scope is accepted", () => {
		const entry = [
			...VALID_LINES,
			"- **Category**: behaviour",
			"- **Scope**: pof",
		].join("\n");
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
		expect(addKnowledge(entry)).toThrow(
			'it needs a "- **Date**: YYYY-MM-DD" line',
		);
	});

	// Harness-name substitution (T2 spec item 4): the reference refusal names the
	// OMP tool `holocron_edit`; the core names the edit operation supplied in the
	// injected index instead. The assertion below is that documented substitution.
	test("a topic that another entry already holds is refused, and the refusal names the edit operation", () => {
		const text = `# KNOWLEDGE\n\n## Entries\n\n### Topic\n- **Decision**: Old\n- **Date**: ${TODAY}\n`;
		const entry = VALID_LINES.join("\n");
		expect(() => applyWrite("KNOWLEDGE", text, { entry })).toThrow(
			"the edit operation named in the injected index",
		);
	});
});

describe("holocron TODO entry format", () => {
	test("a new entry starts with a ### heading", () => {
		const entry = `## A\n- **Date**: ${TODAY}`;
		expect(() =>
			applyWrite("TODO", "# TODO\n\n## Sujets\n", {
				entry,
				section: "## Sujets",
			}),
		).toThrow('starts with a "### <title>" heading');
	});

	test("a new entry without a Date line is refused", () => {
		const entry = "### A\n- **Status**: Open";
		expect(() =>
			applyWrite("TODO", "# TODO\n\n## Sujets\n", {
				entry,
				section: "## Sujets",
			}),
		).toThrow('"- **Date**: YYYY-MM-DD" line');
	});

	test("an entry with a Date line is accepted under its section", () => {
		const entry = `### A\n- **Date**: ${TODAY}\n\nContext.`;
		const text = applyWrite("TODO", "# TODO\n\n## Sujets\n", {
			entry,
			section: "## Sujets",
		});
		expect(todoIndexLines(text.split("\n"))).toEqual(["- A"]);
	});
});

describe("holocron entry edit and removal", () => {
	const TODO_TEXT = `# TODO\n\n## Sujets\n\n### A\n- **Date**: ${TODAY}\n\n### B\n- **Date**: ${TODAY}\n`;
	const KNOWLEDGE_TEXT = `# KNOWLEDGE\n\n## Entries\n\n### A\n- **Decision**: x\n- **Date**: ${TODAY}\n\n### B\n- **Decision**: y\n- **Date**: ${TODAY}\n`;

	test("replaceEntry rewrites the entry in its place and keeps the blank line after it", () => {
		const text = replaceEntry(
			TODO_TEXT,
			"TODO",
			"### A",
			`### A2\n- **Date**: ${TODAY}`,
		);
		expect(text).toBe(
			`# TODO\n\n## Sujets\n\n### A2\n- **Date**: ${TODAY}\n\n### B\n- **Date**: ${TODAY}\n`,
		);
	});

	test("replaceEntry may keep the topic of the KNOWLEDGE entry it replaces", () => {
		const entry = `### A\n- **Decision**: new\n- **Date**: ${TODAY}`;
		expect(replaceEntry(KNOWLEDGE_TEXT, "KNOWLEDGE", "### A", entry)).toContain(
			"- **Decision**: new",
		);
	});

	test("replaceEntry refuses a KNOWLEDGE topic that another entry holds", () => {
		const entry = `### B\n- **Decision**: z\n- **Date**: ${TODAY}`;
		expect(() =>
			replaceEntry(KNOWLEDGE_TEXT, "KNOWLEDGE", "### A", entry),
		).toThrow("already exists");
	});

	test("replaceEntry refuses an entry that breaks the TODO format", () => {
		expect(() =>
			replaceEntry(TODO_TEXT, "TODO", "### A", "### A\n- **Status**: Open"),
		).toThrow('"- **Date**: YYYY-MM-DD" line');
	});

	test("removeEntry deletes one entry and leaves the others as they were", () => {
		expect(removeEntry(KNOWLEDGE_TEXT, "KNOWLEDGE", "### A")).toBe(
			`# KNOWLEDGE\n\n## Entries\n\n### B\n- **Decision**: y\n- **Date**: ${TODAY}\n`,
		);
	});

	test("removeEntry refuses a heading that no entry carries", () => {
		expect(() => removeEntry(TODO_TEXT, "TODO", "### Missing")).toThrow(
			'entry "### Missing" not found',
		);
	});

	test("removeEntry refuses a heading that two entries share", () => {
		const text = `# TODO\n\n### A\n- **Date**: ${TODAY}\n\n### A\n- **Date**: ${TODAY}\n`;
		expect(() => removeEntry(text, "TODO", "### A")).toThrow(
			"have the heading",
		);
	});
});

describe("holocron GLOSSARY rows", () => {
	test("a row is appended to the last table of the file", () => {
		const text = applyWrite(
			"GLOSSARY",
			"# GLOSSARY\n\n| term | def | | src |\n",
			{
				entry: "| x | y | | z |",
			},
		);
		expect(text).toBe(
			"# GLOSSARY\n\n| term | def | | src |\n| x | y | | z |\n",
		);
	});

	test("a row that is not one table row is refused", () => {
		expect(() =>
			applyWrite("GLOSSARY", "# GLOSSARY\n", { entry: "not a row" }),
		).toThrow("table row");
	});
});
