/**
 * KNOWLEDGE, TODO and GLOSSARY entry helpers of the holocron core: entry
 * blocks, validation, save/apply, replace and remove behaviour. Pure functions,
 * no filesystem access, no adapter import.
 *
 * Harness-name substitution (T2 spec item 4): where the reference names the OMP
 * tool `holocron_edit` in a refusal message, the core names the edit operation
 * supplied in the injected index instead.
 */
import {
	ALL_SCOPE,
	BEHAVIOUR_CATEGORY,
	CATEGORIES,
	CATEGORY_FIELD,
	DATE_LINE,
	DECISION_FIELD,
	ENTRIES_HEADING,
	ENTRY_HEADING_LEVEL,
	FILES,
	SCOPE_FIELD,
	SCOPE_TAG,
	SECTION_HEADING_LEVEL,
} from "./constants.ts";
import {
	appendEntry,
	blockEnd,
	fenceMask,
	insertUnderSection,
	lastNonBlankIndex,
} from "./markdown.ts";
import type {
	EntryBlock,
	EntryFile,
	KnowledgeEntry,
	MemoryFile,
	SaveRequest,
} from "./types.ts";
import {
	compareText,
	firstLine,
	headingLevel,
	headingText,
	splitLines,
} from "./text.ts";

// ---------------------------------------------------------------------------
// KNOWLEDGE and TODO entries
// ---------------------------------------------------------------------------

/** The `###` entry blocks from line `from` on: each runs to the next heading of level 3 or higher, skipping fenced code blocks. */
export function entryBlocks(
	lines: readonly string[],
	from: number,
): EntryBlock[] {
	const blocks: EntryBlock[] = [];
	const masked = fenceMask(lines);
	for (let index = from; index < lines.length; index++) {
		if (masked[index]) continue;
		const line = lines[index];
		if (line === undefined || headingLevel(line) !== ENTRY_HEADING_LEVEL)
			continue;
		blocks.push({
			start: index,
			end: blockEnd(lines, index),
			heading: line.trim(),
		});
	}
	return blocks;
}

/** The entries of a file: KNOWLEDGE entries follow `## Entries` (the whole file when absent); TODO entries can sit anywhere. */
export function entryBlocksOf(
	lines: readonly string[],
	file: EntryFile,
): EntryBlock[] {
	if (file === "TODO") return entryBlocks(lines, 0);
	const entriesHeading = lines.findIndex(
		(line) => line.trim() === ENTRIES_HEADING,
	);
	return entryBlocks(lines, entriesHeading < 0 ? 0 : entriesHeading + 1);
}

/** The entry of `file` whose heading line is `heading`; refused when none, or several, carry it. */
function findEntry(
	lines: readonly string[],
	file: EntryFile,
	heading: string,
): EntryBlock {
	const wanted = heading.trim();
	const matches = entryBlocksOf(lines, file).filter(
		(block) => block.heading === wanted,
	);
	const [match, ...others] = matches;
	if (match === undefined)
		throw new Error(
			`holocron: entry "${heading}" not found in ${FILES[file]}.`,
		);
	if (others.length > 0) {
		throw new Error(
			`holocron: ${matches.length} entries of ${FILES[file]} have the heading "${heading}".`,
		);
	}
	return match;
}

/** The lines with the entry headed by `heading` replaced by `entry`, which is validated as a new entry; its trailing blank lines stay. */
export function replaceEntry(
	text: string,
	file: EntryFile,
	heading: string,
	entry: string,
): string {
	const lines = splitLines(text);
	const target = findEntry(lines, file, heading);
	if (file === "KNOWLEDGE") {
		assertKnowledgeEntry(
			entry,
			entryBlocksOf(lines, file).filter(
				(block) => block.start !== target.start,
			),
		);
	} else {
		assertTodoEntry(entry);
	}
	const trailingBlank = lines.slice(
		lastNonBlankIndex(lines, target.start, target.end) + 1,
		target.end,
	);
	return lines
		.toSpliced(
			target.start,
			target.end - target.start,
			...splitLines(entry),
			...trailingBlank,
		)
		.join("\n");
}

/** The text without the entry headed by `heading`; the blank lines around the other entries stay as they were. */
export function removeEntry(
	text: string,
	file: EntryFile,
	heading: string,
): string {
	const lines = splitLines(text);
	const target = findEntry(lines, file, heading);
	return `${lines
		.toSpliced(target.start, target.end - target.start)
		.join("\n")
		.trimEnd()}\n`;
}

function fieldValue(
	body: readonly string[],
	field: string,
): string | undefined {
	const line = body.find((candidate) => candidate.startsWith(field));
	return line?.slice(field.length).trim();
}

function scopeOf(body: readonly string[]): string {
	const declared = fieldValue(body, SCOPE_FIELD)?.split(/\s+/)[0];
	return declared || ALL_SCOPE;
}

function decisionOf(body: readonly string[]): string {
	const decision = fieldValue(body, DECISION_FIELD);
	if (decision !== undefined) return decision;
	const bullet = body.find((line) => line.startsWith("- "));
	return bullet?.slice(2).trim() ?? "";
}

function categoryOf(body: readonly string[]): string | undefined {
	return fieldValue(body, CATEGORY_FIELD)?.split(/\s+/)[0] || undefined;
}

function knowledgeEntries(lines: readonly string[]): KnowledgeEntry[] {
	return entryBlocksOf(lines, "KNOWLEDGE").map((block) => {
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
	const scopes = new Set(knowledgeEntries(lines).map((entry) => entry.scope));
	scopes.delete(ALL_SCOPE);
	return [...scopes].sort(compareText);
}

/** Rank of an entry scope against the current one: current first, then `all`, then the others. */
function scopeRank(entryScope: string, scope: string): number {
	if (entryScope === scope) return 0;
	return entryScope === ALL_SCOPE ? 1 : 2;
}

/** Index lines of the KNOWLEDGE entries except behaviour ones: file order without a scope, else ranked by scope. */
export function knowledgeIndexLines(
	lines: readonly string[],
	scope: string | undefined,
): string[] {
	const entries = knowledgeEntries(lines).filter(
		(entry) => entry.category !== BEHAVIOUR_CATEGORY,
	);
	const ordered =
		scope === undefined
			? entries
			: entries.toSorted(
					(left, right) =>
						scopeRank(left.scope, scope) - scopeRank(right.scope, scope),
				);
	return ordered.map(
		(entry) => `- ${entry.topic} [${entry.scope}] — ${entry.decision}`,
	);
}

/** Index lines of the behaviour entries, in file order: listed in every session whatever their scope. */
export function behaviourIndexLines(lines: readonly string[]): string[] {
	return knowledgeEntries(lines)
		.filter((entry) => entry.category === BEHAVIOUR_CATEGORY)
		.map((entry) => `- ${entry.topic} — ${entry.decision}`);
}

/** Why a KNOWLEDGE entry breaks the format, checked in order, or undefined. */
export function knowledgeEntryProblem(
	lines: readonly string[],
): string | undefined {
	if (headingLevel(lines[0]) !== ENTRY_HEADING_LEVEL)
		return 'it needs a "### <Topic>" heading on its first line';
	const masked = fenceMask(lines);
	const prose = lines.filter((_, index) => !masked[index]);
	if (!fieldValue(prose, DECISION_FIELD))
		return `it needs a non-empty "${DECISION_FIELD}" line`;
	if (!prose.some((line) => DATE_LINE.test(line)))
		return 'it needs a "- **Date**: YYYY-MM-DD" line';
	const category = fieldValue(prose, CATEGORY_FIELD);
	if (
		category !== undefined &&
		!CATEGORIES.some((known) => known === category)
	) {
		return `"${CATEGORY_FIELD}" must be one of ${CATEGORIES.join(", ")}`;
	}
	const scope = fieldValue(prose, SCOPE_FIELD);
	if (scope !== undefined && scope !== ALL_SCOPE && !SCOPE_TAG.test(scope)) {
		return `"${SCOPE_FIELD}" must be one scope tag (lowercase letters, digits and hyphens, starting with a letter) or ${ALL_SCOPE}`;
	}
	return undefined;
}

/** Refuses a KNOWLEDGE entry that breaks the format, or whose topic another entry (`others`) already holds. */
function assertKnowledgeEntry(
	entry: string,
	others: readonly EntryBlock[],
): void {
	const problem = knowledgeEntryProblem(splitLines(entry));
	if (problem !== undefined)
		throw new Error(`holocron: KNOWLEDGE entry rejected: ${problem}.`);
	const topic = headingText(firstLine(entry));
	const wanted = topic.toLowerCase();
	if (
		others.some((block) => headingText(block.heading).toLowerCase() === wanted)
	) {
		throw new Error(
			`holocron: KNOWLEDGE entry rejected: the topic "${topic}" already exists; change that entry with the edit operation named in the injected index.`,
		);
	}
}

/** Why a TODO entry breaks the format, or undefined. */
export function todoEntryProblem(lines: readonly string[]): string | undefined {
	if (headingLevel(lines[0]) !== ENTRY_HEADING_LEVEL)
		return 'an entry starts with a "### <title>" heading';
	const masked = fenceMask(lines);
	const prose = lines.filter((_, index) => !masked[index]);
	if (!prose.some((line) => DATE_LINE.test(line)))
		return 'an entry needs a "- **Date**: YYYY-MM-DD" line';
	return undefined;
}

function assertTodoEntry(entry: string): void {
	const problem = todoEntryProblem(splitLines(entry));
	if (problem !== undefined)
		throw new Error(`holocron: TODO entry rejected: ${problem}.`);
}

function writeKnowledge(text: string, request: SaveRequest): string {
	if (request.section !== undefined)
		throw new Error(
			"holocron: KNOWLEDGE entries always go at the end of the file.",
		);
	assertKnowledgeEntry(
		request.entry,
		entryBlocksOf(splitLines(text), "KNOWLEDGE"),
	);
	return appendEntry(text, request.entry);
}

// ---------------------------------------------------------------------------
// TODO
// ---------------------------------------------------------------------------

export function todoIndexLines(lines: readonly string[]): string[] {
	return entryBlocksOf(lines, "TODO").map(
		(block) => `- ${headingText(block.heading)}`,
	);
}

/** The `##` sections of TODO.md in file order: the only places a new TODO entry goes. */
export function todoSections(lines: readonly string[]): string[] {
	return lines
		.filter((line) => headingLevel(line) === SECTION_HEADING_LEVEL)
		.map((line) => line.trim());
}

function writeTodo(text: string, request: SaveRequest): string {
	const lines = splitLines(text);
	const sections = todoSections(lines);
	if (request.section === undefined) {
		if (sections.length > 0)
			throw new Error(
				`holocron: TODO entries need section, one of: ${sections.join(" ; ")}.`,
			);
		assertTodoEntry(request.entry);
		return appendEntry(text, request.entry);
	}
	if (!sections.includes(request.section)) {
		const sectionList = sections.join(" ; ") || "none";
		throw new Error(
			`holocron: section "${request.section}" not found in TODO.md; sections: ${sectionList}.`,
		);
	}
	assertTodoEntry(request.entry);
	return insertUnderSection(lines, request.section, "TODO", request.entry, [
		"",
	]).join("\n");
}

// ---------------------------------------------------------------------------
// GLOSSARY
// ---------------------------------------------------------------------------

function isGlossaryRow(row: string): boolean {
	return row.startsWith("| ") && row.endsWith(" |") && !row.includes("\n");
}

function writeGlossary(text: string, request: SaveRequest): string {
	const row = request.entry;
	if (!isGlossaryRow(row)) {
		throw new Error(
			'holocron: GLOSSARY entry rejected: give one table row "| term | definition | notes | source |".',
		);
	}
	const lines = splitLines(text);
	if (request.section !== undefined)
		return insertUnderSection(lines, request.section, "GLOSSARY", row, []).join(
			"\n",
		);
	const after = lastNonBlankIndex(lines, 0, lines.length);
	return lines.toSpliced(after + 1, 0, row).join("\n");
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export function applyWrite(
	file: MemoryFile,
	text: string,
	request: SaveRequest,
): string {
	switch (file) {
		case "KNOWLEDGE":
			return writeKnowledge(text, request);
		case "TODO":
			return writeTodo(text, request);
		case "GLOSSARY":
			return writeGlossary(text, request);
	}
}
