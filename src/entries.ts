import { isAbsolute, relative, resolve, sep } from "node:path";
import {
	ALL_SCOPE,
	BEHAVIOUR_CATEGORY,
	CATEGORIES,
	CATEGORY_FIELD,
	DATE_LINE,
	DECISION_FIELD,
	EDIT_TOOL,
	ENTRIES_HEADING,
	ENTRY_HEADING_LEVEL,
	FILES,
	ROOT_MEMORY_FILES,
	SCOPE_FIELD,
	SCOPE_TAG,
	SECTION_HEADING_LEVEL,
	type EntryBlock,
	type EntryFile,
	type ForgetInput,
	type ForgetTarget,
	type KnowledgeEntry,
	type MemoryFile,
	type SaveRequest,
} from "./constants.ts";
import { compareText, firstLine, headingLevel, headingText, nonBlank, splitLines } from "./text.ts";

// ---------------------------------------------------------------------------
// Markdown structure helpers
// ---------------------------------------------------------------------------

/** End index (exclusive) of the block opened by the heading at `start`: the next heading of the same or a higher level. */
export function blockEnd(lines: readonly string[], start: number): number {
	const level = headingLevel(lines[start]);
	for (let index = start + 1; index < lines.length; index++) {
		const candidate = headingLevel(lines[index]);
		if (candidate > 0 && candidate <= level) return index;
	}
	return lines.length;
}

/** Index of the last non-blank line in [from, to), or `from - 1` when there is none. */
export function lastNonBlankIndex(lines: readonly string[], from: number, to: number): number {
	for (let index = to - 1; index >= from; index--) {
		if (lines[index].trim() !== "") return index;
	}
	return from - 1;
}

/** Index of the heading whose trimmed text equals `heading`, or -1. */
export function findHeading(lines: readonly string[], heading: string): number {
	const target = heading.trim();
	return lines.findIndex(line => headingLevel(line) > 0 && line.trim() === target);
}

export function findSectionIndex(lines: readonly string[], section: string, file: MemoryFile): number {
	const index = findHeading(lines, section);
	const level = index < 0 ? 0 : headingLevel(lines[index]);
	if (level < 2 || level > 4) throw new Error(`holocron: section "${section}" not found in ${FILES[file]}.`);
	return index;
}

export function insertUnderSection(
	lines: readonly string[],
	section: string,
	file: MemoryFile,
	entry: string,
	separator: readonly string[],
): string[] {
	const start = findSectionIndex(lines, section, file);
	const end = blockEnd(lines, start);
	const after = lastNonBlankIndex(lines, start, end);
	return lines.toSpliced(after + 1, 0, ...separator, ...splitLines(entry));
}

export function appendEntry(text: string, entry: string): string {
	return `${text.trimEnd()}\n\n${entry}\n`;
}

// ---------------------------------------------------------------------------
// KNOWLEDGE and TODO entries
// ---------------------------------------------------------------------------

/** The `###` entry blocks from line `from` on: each runs to the next heading of level 3 or higher. */
export function entryBlocks(lines: readonly string[], from: number): EntryBlock[] {
	const blocks: EntryBlock[] = [];
	for (let index = from; index < lines.length; index++) {
		if (headingLevel(lines[index]) !== ENTRY_HEADING_LEVEL) continue;
		blocks.push({ start: index, end: blockEnd(lines, index), heading: lines[index].trim() });
	}
	return blocks;
}

/** The entries of a file: KNOWLEDGE entries follow `## Entries` (the whole file when absent); TODO entries can sit anywhere. */
export function entryBlocksOf(lines: readonly string[], file: EntryFile): EntryBlock[] {
	if (file === "TODO") return entryBlocks(lines, 0);
	const entriesHeading = lines.findIndex(line => line.trim() === ENTRIES_HEADING);
	return entryBlocks(lines, entriesHeading < 0 ? 0 : entriesHeading + 1);
}

/** The entry of `file` whose heading line is `heading`; refused when none, or several, carry it. */
export function findEntry(lines: readonly string[], file: EntryFile, heading: string): EntryBlock {
	const wanted = heading.trim();
	const matches = entryBlocksOf(lines, file).filter(block => block.heading === wanted);
	if (matches.length === 0) throw new Error(`holocron: entry "${heading}" not found in ${FILES[file]}.`);
	if (matches.length > 1) {
		throw new Error(`holocron: ${matches.length} entries of ${FILES[file]} have the heading "${heading}".`);
	}
	return matches[0];
}

/** The lines with the entry headed by `heading` replaced by `entry`, which is validated as a new entry; its trailing blank lines stay. */
export function replaceEntry(text: string, file: EntryFile, heading: string, entry: string): string {
	const lines = splitLines(text);
	const target = findEntry(lines, file, heading);
	if (file === "KNOWLEDGE") {
		assertKnowledgeEntry(
			entry,
			entryBlocksOf(lines, file).filter(block => block.start !== target.start),
		);
	} else {
		assertTodoEntry(entry);
	}
	const trailingBlank = lines.slice(lastNonBlankIndex(lines, target.start, target.end) + 1, target.end);
	return lines
		.toSpliced(target.start, target.end - target.start, ...splitLines(entry), ...trailingBlank)
		.join("\n");
}

/** The text without the entry headed by `heading`; the blank lines around the other entries stay as they were. */
export function removeEntry(text: string, file: EntryFile, heading: string): string {
	const lines = splitLines(text);
	const target = findEntry(lines, file, heading);
	return `${lines.toSpliced(target.start, target.end - target.start).join("\n").trimEnd()}\n`;
}

export function fieldValue(body: readonly string[], field: string): string | undefined {
	const line = body.find(candidate => candidate.startsWith(field));
	return line?.slice(field.length).trim();
}

export function scopeOf(body: readonly string[]): string {
	const declared = fieldValue(body, SCOPE_FIELD)?.split(/\s+/)[0];
	return declared || ALL_SCOPE;
}

export function decisionOf(body: readonly string[]): string {
	const decision = fieldValue(body, DECISION_FIELD);
	if (decision !== undefined) return decision;
	const bullet = body.find(line => line.startsWith("- "));
	return bullet?.slice(2).trim() ?? "";
}

export function categoryOf(body: readonly string[]): string | undefined {
	return fieldValue(body, CATEGORY_FIELD)?.split(/\s+/)[0] || undefined;
}

export function knowledgeEntries(lines: readonly string[]): KnowledgeEntry[] {
	return entryBlocksOf(lines, "KNOWLEDGE").map(block => {
		const body = lines.slice(block.start + 1, block.end);
		return {
			topic: headingText(block.heading),
			scope: scopeOf(body),
			category: categoryOf(body),
			decision: decisionOf(body),
		};
	});
}

/** The distinct scope tags of KNOWLEDGE entries, without `all`, sorted: the tags a prompt may name. */
export function knownScopes(lines: readonly string[]): string[] {
	const scopes = new Set(knowledgeEntries(lines).map(entry => entry.scope));
	scopes.delete(ALL_SCOPE);
	return [...scopes].sort(compareText);
}

/** Rank of an entry scope against the current one: current first, then `all`, then the others. */
export function scopeRank(entryScope: string, scope: string): number {
	if (entryScope === scope) return 0;
	return entryScope === ALL_SCOPE ? 1 : 2;
}

/** Index lines of the KNOWLEDGE entries except behaviour ones: file order without a scope, else ranked by scope. */
export function knowledgeIndexLines(lines: readonly string[], scope: string | undefined): string[] {
	const entries = knowledgeEntries(lines).filter(entry => entry.category !== BEHAVIOUR_CATEGORY);
	const ordered =
		scope === undefined
			? entries
			: entries.toSorted((left, right) => scopeRank(left.scope, scope) - scopeRank(right.scope, scope));
	return ordered.map(entry => `- ${entry.topic} [${entry.scope}] — ${entry.decision}`);
}

/** Index lines of the behaviour entries, in file order: listed in every session whatever their scope. */
export function behaviourIndexLines(lines: readonly string[]): string[] {
	return knowledgeEntries(lines)
		.filter(entry => entry.category === BEHAVIOUR_CATEGORY)
		.map(entry => `- ${entry.topic} — ${entry.decision}`);
}

/** Why a KNOWLEDGE entry breaks the format, checked in order, or undefined. */
export function knowledgeEntryProblem(lines: readonly string[]): string | undefined {
	if (headingLevel(lines[0]) !== ENTRY_HEADING_LEVEL) return 'it needs a "### <Topic>" heading on its first line';
	if (!fieldValue(lines, DECISION_FIELD)) return `it needs a non-empty "${DECISION_FIELD}" line`;
	if (!lines.some(line => DATE_LINE.test(line))) return 'it needs a "- **Date**: YYYY-MM-DD" line';
	const category = fieldValue(lines, CATEGORY_FIELD);
	if (category !== undefined && !CATEGORIES.some(known => known === category)) {
		return `"${CATEGORY_FIELD}" must be one of ${CATEGORIES.join(", ")}`;
	}
	const scope = fieldValue(lines, SCOPE_FIELD);
	if (scope !== undefined && scope !== ALL_SCOPE && !SCOPE_TAG.test(scope)) {
		return `"${SCOPE_FIELD}" must be one scope tag (lowercase letters, digits and hyphens, starting with a letter) or ${ALL_SCOPE}`;
	}
	return undefined;
}

/** Refuses a KNOWLEDGE entry that breaks the format, or whose topic another entry (`others`) already holds. */
export function assertKnowledgeEntry(entry: string, others: readonly EntryBlock[]): void {
	const problem = knowledgeEntryProblem(splitLines(entry));
	if (problem !== undefined) throw new Error(`holocron: KNOWLEDGE entry rejected: ${problem}.`);
	const topic = headingText(firstLine(entry));
	const wanted = topic.toLowerCase();
	if (others.some(block => headingText(block.heading).toLowerCase() === wanted)) {
		throw new Error(
			`holocron: KNOWLEDGE entry rejected: the topic "${topic}" already exists; change that entry with ${EDIT_TOOL}.`,
		);
	}
}

/** Why a TODO entry breaks the format, or undefined. */
export function todoEntryProblem(lines: readonly string[]): string | undefined {
	if (headingLevel(lines[0]) !== ENTRY_HEADING_LEVEL) return 'an entry starts with a "### <title>" heading';
	if (!lines.some(line => DATE_LINE.test(line))) return 'an entry needs a "- **Date**: YYYY-MM-DD" line';
	return undefined;
}

export function assertTodoEntry(entry: string): void {
	const problem = todoEntryProblem(splitLines(entry));
	if (problem !== undefined) throw new Error(`holocron: TODO entry rejected: ${problem}.`);
}

export function writeKnowledge(text: string, request: SaveRequest): string {
	if (request.section !== undefined) throw new Error("holocron: KNOWLEDGE entries always go at the end of the file.");
	assertKnowledgeEntry(request.entry, entryBlocksOf(splitLines(text), "KNOWLEDGE"));
	return appendEntry(text, request.entry);
}

// ---------------------------------------------------------------------------
// TODO
// ---------------------------------------------------------------------------

export function todoIndexLines(lines: readonly string[]): string[] {
	return entryBlocksOf(lines, "TODO").map(block => `- ${headingText(block.heading)}`);
}

/** The `##` sections of TODO.md in file order: the only places a new TODO entry goes. */
export function todoSections(lines: readonly string[]): string[] {
	return lines.filter(line => headingLevel(line) === SECTION_HEADING_LEVEL).map(line => line.trim());
}

export function writeTodo(text: string, request: SaveRequest): string {
	const lines = splitLines(text);
	const sections = todoSections(lines);
	if (request.section === undefined) {
		if (sections.length > 0) throw new Error(`holocron: TODO entries need section, one of: ${sections.join(" ; ")}.`);
		assertTodoEntry(request.entry);
		return appendEntry(text, request.entry);
	}
	if (!sections.includes(request.section)) {
		const sectionList = sections.join(" ; ") || "none";
		throw new Error(`holocron: section "${request.section}" not found in TODO.md; sections: ${sectionList}.`);
	}
	assertTodoEntry(request.entry);
	return insertUnderSection(lines, request.section, "TODO", request.entry, [""]).join("\n");
}

// ---------------------------------------------------------------------------
// GLOSSARY
// ---------------------------------------------------------------------------

export function isGlossaryRow(row: string): boolean {
	return row.startsWith("| ") && row.endsWith(" |") && !row.includes("\n");
}

export function writeGlossary(text: string, request: SaveRequest): string {
	const row = request.entry;
	if (!isGlossaryRow(row)) {
		throw new Error('holocron: GLOSSARY entry rejected: give one table row "| term | definition | notes | source |".');
	}
	const lines = splitLines(text);
	if (request.section !== undefined) return insertUnderSection(lines, request.section, "GLOSSARY", row, []).join("\n");
	const after = lastNonBlankIndex(lines, 0, lines.length);
	return lines.toSpliced(after + 1, 0, row).join("\n");
}

// ---------------------------------------------------------------------------
// Writes and targets
// ---------------------------------------------------------------------------

export function applyWrite(file: MemoryFile, text: string, request: SaveRequest): string {
	switch (file) {
		case "KNOWLEDGE":
			return writeKnowledge(text, request);
		case "TODO":
			return writeTodo(text, request);
		case "GLOSSARY":
			return writeGlossary(text, request);
	}
}

export function forgetTargetOf(input: ForgetInput): ForgetTarget {
	const note = nonBlank(input.note);
	const heading = nonBlank(input.heading);
	if (note !== undefined && input.file === undefined && heading === undefined) return { kind: "note", note };
	if (input.file !== undefined && heading !== undefined && note === undefined) {
		return { kind: "entry", file: input.file, heading };
	}
	throw new Error("holocron: give file and heading to forget an entry, or note to forget a document note.");
}

/** A document note: a Markdown file that is not one of the root memory files. */
export function isDocumentNote(path: string): boolean {
	return path.endsWith(".md") && !ROOT_MEMORY_FILES.has(path);
}

/** The memory-relative path of a document note; refused when it leaves the memory directory or is not a document note. */
export function notePath(dataDir: string, note: string): string {
	const relativePath = relative(dataDir, resolve(dataDir, note)).split(sep).join("/");
	const leaves = relativePath === "" || isAbsolute(relativePath) || relativePath.split("/")[0] === "..";
	if (leaves || !isDocumentNote(relativePath)) {
		throw new Error(`holocron: "${note}" is not a document note of the memory directory.`);
	}
	return relativePath;
}
