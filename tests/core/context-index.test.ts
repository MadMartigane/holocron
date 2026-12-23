import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { buildIndex, promptScope } from "../../src/core/context-index.ts";
import type { IndexNames } from "../../src/core/types.ts";
import { createTempMemory, removeTempMemory } from "../helpers/temp-memory.ts";

// Ported from holocron.test.ts:122-208 ("holocron index scope and behaviour");
// assertions unchanged.
//
// Harness-name substitution (T2 spec item 4): the reference buildIndex hard-codes
// the OMP tool names in the index header; the core receives them from the adapter
// as `IndexNames`. These are the OMP reference names, so the produced index
// matches the reference byte for byte.
const INDEX_NAMES: IndexNames = {
	save: "holocron_save",
	edit: "holocron_edit",
	forget: "holocron_forget",
	skill: "skill://holocron",
};

const TODAY = "2026-11-25";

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

/**
 * The lines of the index under `heading`, up to the next `## ` heading, blank lines left out.
 * Throws when the heading is missing, so a renamed heading fails the test instead of passing it.
 */
function sectionLines(index: string, heading: string): string[] {
	const lines = index.split("\n");
	const start = lines.indexOf(heading);
	if (start < 0)
		throw new Error(`index has no "${heading}" heading:\n${index}`);
	const following = lines.slice(start + 1);
	const end = following.findIndex((line) => line.startsWith("## "));
	return following
		.slice(0, end < 0 ? undefined : end)
		.filter((line) => line !== "");
}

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

	test("a known #tag in the prompt is the current scope and ranks its entries first", async () => {
		const index = await buildIndex(
			memoryDirectory,
			"fix the bug #pof please",
			INDEX_NAMES,
		);
		expect(index).toContain("Current scope: pof");
		expect(sectionLines(index, KNOWLEDGE_HEADING)[0]).toBe(
			"- Pof rule [pof] — Pof decision",
		);
	});

	test("a prompt without a known tag keeps file order and names no scope", async () => {
		const index = await buildIndex(
			memoryDirectory,
			"no tag here #123",
			INDEX_NAMES,
		);
		expect(index).toContain("Current scope: none");
		expect(index).toContain("Scopes: pof, wp");
		expect(sectionLines(index, KNOWLEDGE_HEADING)).toEqual([
			"- Wp rule [wp] — Wp decision",
			"- Pof rule [pof] — Pof decision",
			"- Cross cutting [all] — Everywhere",
		]);
	});

	test("a behaviour entry is listed under the behaviour section and not under KNOWLEDGE", async () => {
		const index = await buildIndex(
			memoryDirectory,
			"fix the bug #pof please",
			INDEX_NAMES,
		);
		expect(sectionLines(index, BEHAVIOUR_HEADING)).toEqual([
			"- Be brief — Answer briefly",
		]);
		expect(sectionLines(index, KNOWLEDGE_HEADING).join("\n")).not.toContain(
			"Be brief",
		);
	});

	test("the index holds no LOG section and lists TODO entry headings", async () => {
		const directory = await memoryWith({
			"KNOWLEDGE.md": KNOWLEDGE_TEXT,
			"TODO.md": `# TODO\n\n## Sujets\n\n### Open item\n- **Date**: ${TODAY}\n`,
		});
		const index = await buildIndex(directory, "no tag", INDEX_NAMES);
		expect(index).not.toContain("## LOG");
		expect(sectionLines(index, "## TODO (entries)")).toEqual(["- Open item"]);
	});

	test("promptScope takes the first known tag and skips unknown ones", () => {
		expect(promptScope("#unknown and #wp", ["pof", "wp"])).toBe("wp");
	});
});

describe("holocron index ordering and budgets", () => {
	// Additional D-1 cases through the public buildIndex: the pinned reference
	// suite has no index-budget cases, so these tests pin the T2 budgets and
	// the omission marker without touching the 40-test parity suite. The budget
	// values are those of the reference (index.ts:30-32) and of
	// src/core/constants.ts (INDEX_MAX_LINES, INDEX_MAX_BYTES,
	// INDEX_LINE_MAX_CHARS).
	const LINE_BUDGET = 200;
	const BYTE_BUDGET = 25_000;
	const LINE_CHAR_BUDGET = 400;
	const KNOWLEDGE_HEADING = "## KNOWLEDGE (entries)";
	const TODO_HEADING = "## TODO (entries)";

	/** Writes a TODO.md holding one entry per title under the `## Sujets` section. */
	async function writeTodos(
		directory: string,
		titles: readonly string[],
	): Promise<void> {
		const lines = ["# TODO", "", "## Sujets", ""];
		for (const title of titles) {
			lines.push(`### ${title}`, `- **Date**: ${TODAY}`, "");
		}
		await writeFile(join(directory, "TODO.md"), lines.join("\n"), "utf8");
	}

	/** The header lines of an index built for `directory` with no known scope. */
	function expectedHeader(directory: string): string[] {
		return [
			"# holocron",
			`Directory: ${directory}`,
			"Current scope: none",
			"Scopes: none",
			`Write with ${INDEX_NAMES.save}, change with ${INDEX_NAMES.edit}, delete with ${INDEX_NAMES.forget}; formats and reading rules in ${INDEX_NAMES.skill}.`,
			"",
		];
	}

	/**
	 * The body lines of an index for a memory holding only TODO entries with
	 * the given index lines: KNOWLEDGE.md is absent, so the behaviour and
	 * KNOWLEDGE sections read `- none`. Requires at least one TODO entry.
	 */
	function expectedBody(entryLines: readonly string[]): string[] {
		return [
			"## Agent behaviour (apply in every session)",
			"- none",
			"",
			KNOWLEDGE_HEADING,
			"- none",
			"",
			TODO_HEADING,
			...entryLines,
			"",
		];
	}

	/** The footer lines for `directory` (TODO.md declares `## Sujets`, no INDEX.md). */
	function expectedFooter(directory: string): string[] {
		return [
			"## Read on demand",
			`- ${join(directory, "KNOWLEDGE.md")}`,
			`- ${join(directory, "TODO.md")} (sections: ## Sujets)`,
			`- ${join(directory, "GLOSSARY.md")}`,
		];
	}

	const MARKER_PATTERN = /^- … (\d+) more lines omitted: read the files below$/;

	/**
	 * The omission marker of the index lines: its position, exact text and
	 * omitted-line count. Throws when no line carries the exact marker text.
	 */
	function readMarker(lines: readonly string[]): {
		at: number;
		text: string;
		omitted: number;
	} {
		const at = lines.findIndex((line) => line.includes("more lines omitted"));
		if (at < 0)
			throw new Error(`index has no omission marker:\n${lines.join("\n")}`);
		const text = lines[at] ?? "";
		const count = MARKER_PATTERN.exec(text)?.[1];
		if (count === undefined)
			throw new Error(`malformed omission marker: ${JSON.stringify(text)}`);
		return { at, text, omitted: Number(count) };
	}

	/**
	 * TODO titles whose index lines add exactly `extra` bytes over the constant
	 * part of the index: an entry with a title of `t` ASCII characters adds its
	 * `- <title>` line plus one newline, `t + 3` bytes. Every title stays within
	 * the 400-code-point line budget so the line clip leaves it unchanged.
	 */
	function titlesAddingBytes(extra: number): string[] {
		if (extra < 3)
			throw new Error(`cannot add ${extra} bytes with whole index entries`);
		const titles: string[] = [];
		let remaining = extra;
		while (remaining > 401) {
			titles.push("x".repeat(398));
			remaining -= 401;
		}
		if (remaining >= 3) {
			titles.push("x".repeat(remaining - 3));
		} else {
			// A remainder of 1 or 2 bytes cannot open a new entry (its line and
			// newline alone cost 3 bytes): split the last full entry in two.
			titles.pop();
			const total = 395 + remaining;
			const first = Math.floor(total / 2);
			titles.push("x".repeat(first), "x".repeat(total - first));
		}
		return titles;
	}

	/** The index line of a TODO entry titled `title`, after the 400-code-point clip. */
	function expectedEntryLine(title: string): string {
		const characters = Array.from(title);
		return characters.length > LINE_CHAR_BUDGET - 2
			? `- ${characters.slice(0, LINE_CHAR_BUDGET - 3).join("")}…`
			: `- ${title}`;
	}

	test("current, all and other scopes rank as a whole under #pof, each rank keeping file order", async () => {
		const entries = [
			["Alpha", "wp", "Alpha decision"],
			["Beta", "pof", "Beta decision"],
			["Gamma", "all", "Gamma decision"],
			["Delta", "wp", "Delta decision"],
			["Epsilon", "pof", "Epsilon decision"],
			["Zeta", "all", "Zeta decision"],
		] as const;
		const knowledge = [
			"# KNOWLEDGE",
			"",
			"## Entries",
			"",
			...entries.flatMap(([topic, scope, decision]) => [
				`### ${topic}`,
				`- **Scope**: ${scope}`,
				`- **Decision**: ${decision}`,
				`- **Date**: ${TODAY}`,
				"",
			]),
		].join("\n");
		const directory = await memoryWith({ "KNOWLEDGE.md": knowledge });
		const index = await buildIndex(
			directory,
			"fix the bug #pof please",
			INDEX_NAMES,
		);
		expect(index).toContain("Current scope: pof");
		expect(index).toContain("Scopes: pof, wp");
		expect(sectionLines(index, KNOWLEDGE_HEADING)).toEqual([
			"- Beta [pof] — Beta decision",
			"- Epsilon [pof] — Epsilon decision",
			"- Gamma [all] — Gamma decision",
			"- Zeta [all] — Zeta decision",
			"- Alpha [wp] — Alpha decision",
			"- Delta [wp] — Delta decision",
		]);
	});

	test("exactly 200 short ASCII lines fit without an omission marker", async () => {
		const directory = await memoryWith({});
		const titles = Array.from(
			{ length: 182 },
			(_, position) => `Item ${position + 1}`,
		);
		await writeTodos(directory, titles);
		const index = await buildIndex(directory, "no tag", INDEX_NAMES);
		const lines = index.split("\n");
		expect(lines.length).toBe(LINE_BUDGET);
		expect(Buffer.byteLength(index, "utf8")).toBeLessThanOrEqual(BYTE_BUDGET);
		expect(index).not.toContain("more lines omitted");
		for (const line of lines) {
			expect(Array.from(line).length).toBeLessThanOrEqual(LINE_CHAR_BUDGET);
			expect(line).toMatch(/^[\x20-\x7E]*$/);
		}
		expect(lines).toEqual([
			...expectedHeader(directory),
			...expectedBody(titles.map((title) => `- ${title}`)),
			...expectedFooter(directory),
		]);
	});

	test("201 lines trim to 200 with the marker consuming one line and the actual count", async () => {
		const directory = await memoryWith({});
		const titles = Array.from(
			{ length: 183 },
			(_, position) => `Item ${position + 1}`,
		);
		await writeTodos(directory, titles);
		const index = await buildIndex(directory, "no tag", INDEX_NAMES);
		const lines = index.split("\n");
		const marker = readMarker(lines);
		const header = expectedHeader(directory);
		const body = expectedBody(titles.map((title) => `- ${title}`));
		const footer = expectedFooter(directory);
		expect(lines.length).toBe(LINE_BUDGET); // 201 input lines become 200
		expect(lines.slice(0, header.length)).toEqual(header); // header kept whole
		expect(lines.slice(marker.at + 1)).toEqual(footer); // footer kept whole
		const keptBody = lines.slice(header.length, marker.at);
		expect(keptBody).toEqual(body.slice(0, keptBody.length)); // maximal prefix
		expect(marker.omitted).toBe(body.length - keptBody.length); // actual N
		expect(marker.text).toBe("- … 2 more lines omitted: read the files below");
		// The marker consumes one of the 200 lines: keeping one more body line
		// (marker included) would exceed the line budget.
		expect(header.length + keptBody.length + 2 + footer.length).toBeGreaterThan(
			LINE_BUDGET,
		);
		expect(Buffer.byteLength(index, "utf8")).toBeLessThanOrEqual(BYTE_BUDGET);
	});

	test("exactly 25,000 UTF-8 bytes fit without an omission marker", async () => {
		const directory = await memoryWith({});
		// Measure the constant part of the index once: everything but one entry.
		await writeTodos(directory, ["x".repeat(398)]);
		const probe = await buildIndex(directory, "no tag", INDEX_NAMES);
		const constantBytes = Buffer.byteLength(probe, "utf8") - (398 + 3);
		const titles = titlesAddingBytes(BYTE_BUDGET - constantBytes);
		await writeTodos(directory, titles);
		const index = await buildIndex(directory, "no tag", INDEX_NAMES);
		const lines = index.split("\n");
		expect(Buffer.byteLength(index, "utf8")).toBe(BYTE_BUDGET);
		expect(lines.length).toBeLessThan(LINE_BUDGET);
		expect(index).not.toContain("more lines omitted");
		for (const line of lines) {
			expect(Array.from(line).length).toBeLessThanOrEqual(LINE_CHAR_BUDGET);
		}
		expect(lines).toEqual([
			...expectedHeader(directory),
			...expectedBody(titles.map((title) => `- ${title}`)),
			...expectedFooter(directory),
		]);
	});

	test("just over 25,000 UTF-8 bytes trims by bytes with fewer than 200 lines", async () => {
		const directory = await memoryWith({});
		await writeTodos(directory, ["x".repeat(398)]);
		const probe = await buildIndex(directory, "no tag", INDEX_NAMES);
		const constantBytes = Buffer.byteLength(probe, "utf8") - (398 + 3);
		const titles = titlesAddingBytes(BYTE_BUDGET + 1 - constantBytes);
		await writeTodos(directory, titles);
		const index = await buildIndex(directory, "no tag", INDEX_NAMES);
		const lines = index.split("\n");
		const marker = readMarker(lines);
		const header = expectedHeader(directory);
		const body = expectedBody(titles.map((title) => `- ${title}`));
		const footer = expectedFooter(directory);
		expect(Buffer.byteLength(index, "utf8")).toBeLessThanOrEqual(BYTE_BUDGET);
		expect(lines.length).toBeLessThan(LINE_BUDGET); // byte-driven, not line-driven
		expect(lines.slice(0, header.length)).toEqual(header);
		expect(lines.slice(marker.at + 1)).toEqual(footer);
		const keptBody = lines.slice(header.length, marker.at);
		expect(keptBody).toEqual(body.slice(0, keptBody.length));
		expect(marker.omitted).toBe(body.length - keptBody.length);
		for (const line of lines) {
			expect(Array.from(line).length).toBeLessThanOrEqual(LINE_CHAR_BUDGET);
		}
		// Maximality with the marker counted in the byte budget: keeping the
		// next body line, with the marker counting one fewer omitted line,
		// would exceed 25,000 UTF-8 bytes.
		const candidate = [
			...lines.slice(0, marker.at),
			body[keptBody.length] ?? "",
			marker.text.replace(/… \d+ more/, `… ${marker.omitted - 1} more`),
			...footer,
		].join("\n");
		expect(Buffer.byteLength(candidate, "utf8")).toBeGreaterThan(BYTE_BUDGET);
	});

	test("multibyte lines fit the 400-code-point budget but the index trims by bytes", async () => {
		const directory = await memoryWith({});
		// 398 astral characters per title: each index line is exactly 400 code
		// points (unchanged by the clip) but 1,594 UTF-8 bytes.
		const titles = Array.from({ length: 16 }, () => "😀".repeat(398));
		await writeTodos(directory, titles);
		const entryLines = titles.map((title) => `- ${title}`);
		const full = [
			...expectedHeader(directory),
			...expectedBody(entryLines),
			...expectedFooter(directory),
		].join("\n");
		// The scenario: every line fits the character budget and the whole index
		// is below 25,000 characters, yet above 25,000 UTF-8 bytes.
		for (const line of full.split("\n")) {
			expect(Array.from(line).length).toBeLessThanOrEqual(LINE_CHAR_BUDGET);
		}
		expect(Array.from(full).length).toBeLessThan(BYTE_BUDGET);
		expect(Buffer.byteLength(full, "utf8")).toBeGreaterThan(BYTE_BUDGET);
		const index = await buildIndex(directory, "no tag", INDEX_NAMES);
		const lines = index.split("\n");
		const marker = readMarker(lines);
		const header = expectedHeader(directory);
		const body = expectedBody(entryLines);
		const footer = expectedFooter(directory);
		expect(Buffer.byteLength(index, "utf8")).toBeLessThanOrEqual(BYTE_BUDGET);
		expect(lines.length).toBeLessThan(LINE_BUDGET); // byte-driven, not line-driven
		expect(lines.slice(0, header.length)).toEqual(header);
		expect(lines.slice(marker.at + 1)).toEqual(footer);
		const keptBody = lines.slice(header.length, marker.at);
		expect(keptBody).toEqual(body.slice(0, keptBody.length));
		expect(marker.omitted).toBe(body.length - keptBody.length);
		for (const line of lines) {
			expect(Array.from(line).length).toBeLessThanOrEqual(LINE_CHAR_BUDGET);
		}
	});

	test("a 400-code-point line is unchanged and a 401-code-point line is clipped to 399 plus an ellipsis", async () => {
		const directory = await memoryWith({});
		const titles = [
			"a".repeat(398), // index line: 400 code points, unchanged
			"b".repeat(399), // index line: 401 code points, clipped
			"😀".repeat(398), // astral: 400 code points, unchanged
			"😀".repeat(399), // astral: 401 code points, clipped by code point
			"é".repeat(399), // BMP multibyte: 401 code points, clipped
		];
		await writeTodos(directory, titles);
		const index = await buildIndex(directory, "no tag", INDEX_NAMES);
		const lines = index.split("\n");
		expect(lines).toEqual([
			...expectedHeader(directory),
			...expectedBody(titles.map(expectedEntryLine)),
			...expectedFooter(directory),
		]);
		const entryLines = sectionLines(index, TODO_HEADING);
		expect(entryLines).toHaveLength(titles.length);
		expect(entryLines[0]).toBe(`- ${"a".repeat(398)}`); // 400 code points: unchanged
		expect(Array.from(entryLines[0] ?? "")).toHaveLength(LINE_CHAR_BUDGET);
		expect(entryLines[1]).toBe(`- ${"b".repeat(397)}…`); // 401 code points: 399 + ellipsis
		expect(Array.from(entryLines[1] ?? "")).toHaveLength(LINE_CHAR_BUDGET);
		expect(entryLines[2]).toBe(`- ${"😀".repeat(398)}`); // astral: 400 code points unchanged
		expect(entryLines[3]).toBe(
			`- ${Array.from("😀".repeat(399)).slice(0, 397).join("")}…`,
		); // astral 401 code points: clipped by code point, not UTF-16 unit
		expect(Array.from(entryLines[3] ?? "")).toHaveLength(LINE_CHAR_BUDGET);
		expect(entryLines[4]).toBe(`- ${"é".repeat(397)}…`); // BMP multibyte: clipped
		for (const line of lines) {
			expect(Array.from(line).length).toBeLessThanOrEqual(LINE_CHAR_BUDGET);
		}
		expect(index).not.toContain("more lines omitted");
	});
});
