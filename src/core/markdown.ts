/**
 * Pure Markdown structure helpers of the holocron core: frontmatter parsing,
 * format-version refusal, templates, heading/block utilities and
 * document-note classification. No filesystem access, no adapter import.
 */
import {
	FENCE_LINE,
	FILES,
	FORMAT_PROPERTY,
	FORMAT_VERSION,
	FRONTMATTER_FENCE,
	FRONTMATTER_PROPERTY,
	QUOTED_VALUE,
	ROOT_MEMORY_FILES,
	TEMPLATE_SECTIONS,
} from "./constants.ts";
import type { MemoryFile } from "./types.ts";
import { headingLevel, splitLines } from "./text.ts";

export function templateFor(file: MemoryFile): string {
	const lines = [
		FRONTMATTER_FENCE,
		`${FORMAT_PROPERTY}: ${FORMAT_VERSION}`,
		FRONTMATTER_FENCE,
		"",
		`# ${file}`,
		"",
		...(TEMPLATE_SECTIONS[file] ?? []),
	];
	return `${lines.join("\n")}\n`;
}

/** Index of the closing fence of the frontmatter, or -1 when the file opens none or never closes it. */
export function frontmatterEnd(lines: readonly string[]): number {
	if (lines[0]?.trim() !== FRONTMATTER_FENCE) return -1;
	return lines.findIndex(
		(line, index) => index > 0 && line.trim() === FRONTMATTER_FENCE,
	);
}

/** The frontmatter properties of a file, one quote pair removed from each value; empty when the file has no frontmatter. */
export function readFrontmatter(
	lines: readonly string[],
): ReadonlyMap<string, string> {
	const end = frontmatterEnd(lines);
	if (end < 0) return new Map();
	const properties = new Map<string, string>();
	for (const line of lines.slice(1, end)) {
		const match = FRONTMATTER_PROPERTY.exec(line);
		if (match !== null && match[1] !== undefined && match[2] !== undefined) {
			properties.set(match[1], match[2].trim().replace(QUOTED_VALUE, "$2"));
		}
	}
	return properties;
}

/** Refuses to write a file that declares another holocron-format; a file without the property is legacy and accepted. */
export function assertWritableFormat(file: string, text: string): void {
	const declared = readFrontmatter(splitLines(text)).get(FORMAT_PROPERTY);
	if (declared !== undefined && declared !== FORMAT_VERSION) {
		throw new Error(
			`holocron: ${file} declares holocron-format "${declared}"; this holocron writes format ${FORMAT_VERSION} only.`,
		);
	}
}

// ---------------------------------------------------------------------------
// Markdown structure helpers
// ---------------------------------------------------------------------------

/**
 * Boolean mask marking fenced code lines: `true` for opening/closing fence
 * lines and every line inside a fenced code block.
 */
export function fenceMask(lines: readonly string[]): boolean[] {
	let inFence = false;
	return lines.map((line) => {
		if (FENCE_LINE.test(line)) {
			inFence = !inFence;
			return true;
		}
		return inFence;
	});
}

/** End index (exclusive) of the block opened by the heading at `start`: the next heading of the same or a higher level outside fenced code blocks. */
export function blockEnd(lines: readonly string[], start: number): number {
	const level = headingLevel(lines[start]);
	const masked = fenceMask(lines);
	for (let index = start + 1; index < lines.length; index++) {
		if (masked[index]) continue;
		const candidate = headingLevel(lines[index]);
		if (candidate > 0 && candidate <= level) return index;
	}
	return lines.length;
}

/** Index of the last non-blank line in [from, to), or `from - 1` when there is none. */
export function lastNonBlankIndex(
	lines: readonly string[],
	from: number,
	to: number,
): number {
	for (let index = to - 1; index >= from; index--) {
		if ((lines[index] ?? "").trim() !== "") return index;
	}
	return from - 1;
}

/** Index of the heading whose trimmed text equals `heading`, or -1. */
export function findHeading(lines: readonly string[], heading: string): number {
	const target = heading.trim();
	return lines.findIndex(
		(line) => headingLevel(line) > 0 && line.trim() === target,
	);
}

function findSectionIndex(
	lines: readonly string[],
	section: string,
	file: MemoryFile,
): number {
	const index = findHeading(lines, section);
	const level = index < 0 ? 0 : headingLevel(lines[index]);
	if (level < 2 || level > 4)
		throw new Error(
			`holocron: section "${section}" not found in ${FILES[file]}.`,
		);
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

/** A document note: a Markdown file that is not one of the root memory files. */
export function isDocumentNote(path: string): boolean {
	return path.endsWith(".md") && !ROOT_MEMORY_FILES.has(path);
}
