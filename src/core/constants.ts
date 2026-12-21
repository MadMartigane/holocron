/**
 * Format constants of the holocron core: the file set, the format version, the
 * entry fields, the scope tags and the patterns of the canonical norm.
 *
 * These are data shared by every task (T2-T4), including the document-note and
 * lint constants that T3 will consume. Harness-specific names (tool names,
 * config paths, message types, provenance limits) are deliberately not here.
 */
import type { MemoryFile } from "./types.ts";

/** The core memory files at the root of the memory directory. */
export const FILES = {
	KNOWLEDGE: "KNOWLEDGE.md",
	TODO: "TODO.md",
	GLOSSARY: "GLOSSARY.md",
} as const satisfies Readonly<Record<MemoryFile, string>>;

/** Sections created in a new file of each kind. */
export const TEMPLATE_SECTIONS: Readonly<
	Partial<Record<MemoryFile, readonly string[]>>
> = {
	KNOWLEDGE: ["## Entries"],
	TODO: ["## Sujets"],
};

export const INDEX_FILE = "INDEX.md";
export const INDEX_MAX_LINES = 200;
export const INDEX_MAX_BYTES = 25_000;
export const INDEX_LINE_MAX_CHARS = 400;

export const ALL_SCOPE = "all";
export const BEHAVIOUR_CATEGORY = "behaviour";
export const CATEGORIES = [
	"decision",
	"fact",
	"principle",
	"pitfall",
	BEHAVIOUR_CATEGORY,
] as const;

export const FORMAT_PROPERTY = "holocron-format";
export const FORMAT_VERSION = "1";
export const FRONTMATTER_FENCE = "---";

export const ENTRIES_HEADING = "## Entries";
/** Entries are `###` headings; a `##` heading is a section of TODO.md. */
export const ENTRY_HEADING_LEVEL = 3;
export const SECTION_HEADING_LEVEL = 2;
export const DECISION_FIELD = "- **Decision**:";
export const SCOPE_FIELD = "- **Scope**:";
export const CATEGORY_FIELD = "- **Category**:";

export const HEADING = /^(#{1,6}) /;
/** A scope tag: lowercase words joined by single hyphens, as written in a Scope field. */
export const SCOPE_TAG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
/** A `#scope` tag in a prompt, not followed by more tag characters. */
export const PROMPT_SCOPE_TAG =
	/(?:^|\s)#([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?![a-z0-9-])/g;
/** A `- **Date**: YYYY-MM-DD` line of an entry. */
export const DATE_LINE = /^- \*\*Date\*\*: \d{4}-\d{2}-\d{2}$/;
/** A date line with words after the date; holocron keeps only the leading date. */
export const DATE_LINE_WITH_SUFFIX =
	/^(- \*\*Date\*\*: \d{4}-\d{2}-\d{2})\s+\S.*$/;
/** A `key: value` line of a frontmatter. */
export const FRONTMATTER_PROPERTY = /^([A-Za-z0-9_-]+):\s*(.*)$/;
/** A value wrapped in one pair of double or single quotes. */
export const QUOTED_VALUE = /^(["'])(.*)\1$/;
/** A wikilink or an embed; its inner text is group 1. */
export const WIKILINK = /!?\[\[([^\]\n]+)\]\]/g;
/** Splits a line at its inline code spans: the odd pieces are the code spans, the even ones prose. */
export const INLINE_CODE_SPLIT = /(`[^`\n]*`)/;
/** Where a link target ends: an alias bar, escaped or not, or a heading. */
export const LINK_TARGET_END = /\\?\||#/;
/** A line that opens or closes a fenced code block. */
export const FENCE_LINE = /^\s*(?:```|~~~)/;
/** The extension of a linked file name; a link without one names a Markdown file. */
export const FILE_EXTENSION = /\.[A-Za-z0-9]+$/;
/** A document note that holocron must not keep: handoffs, review findings and scratch notes. */
export const TEMPORARY_FILE_NAME = /HANDOFF|^REVIEW_/i;

/** A quoted group (double quotes, backticks, guillemets) as one token, or a bare word. */
export const MESSAGE_TOKEN = /"([^"]+)"|`([^`]+)`|«\s*([^»]+?)\s*»|(\S+)/g;
export const TRAILING_PUNCTUATION = /[.,;:!?)]+$/;

/** Document-note format constants; lint rules HL2, HL3 and HL8 are implemented in T3. */
export const NOTE_TYPES = [
	"decision",
	"proposal",
	"reference",
	"guide",
	"meeting",
] as const;
export const DESCRIPTION_PROPERTY = "description";
export const NOTE_TYPE_PROPERTY = "type";
export const NO_DESCRIPTION = "(no description)";
export const NOTE_DESCRIPTION_MAX_CHARS = 200;

/** The root files that are not document notes. */
export const ROOT_MEMORY_FILES: ReadonlySet<string> = new Set([
	...Object.values(FILES),
	INDEX_FILE,
]);

/** Header of a generated INDEX.md. */
export const INDEX_HEADER = `${FRONTMATTER_FENCE}\n${FORMAT_PROPERTY}: ${FORMAT_VERSION}\n${FRONTMATTER_FENCE}\n\n# INDEX\n\n`;
