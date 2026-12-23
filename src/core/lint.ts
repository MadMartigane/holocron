/**
 * Lint, repairs and INDEX.md of the holocron core: the HL1-HL8 rules, the
 * certain non-deleting repairs, the INDEX.md rebuild and the lint report.
 *
 * Ported from the reference "Lint, repairs and INDEX.md" section; pure line
 * logic stays pure, and the only filesystem access goes through storage.ts.
 * No adapter import.
 */
import { basename, join } from "node:path";
import {
	DATE_LINE_WITH_SUFFIX,
	DESCRIPTION_PROPERTY,
	FILES,
	FILE_EXTENSION,
	FORMAT_PROPERTY,
	FORMAT_VERSION,
	FRONTMATTER_FENCE,
	INDEX_FILE,
	INDEX_HEADER,
	INLINE_CODE_SPLIT,
	LINK_TARGET_END,
	NO_DESCRIPTION,
	NOTE_DESCRIPTION_MAX_CHARS,
	NOTE_TYPE_PROPERTY,
	NOTE_TYPES,
	TEMPORARY_FILE_NAME,
	WIKILINK,
} from "./constants.ts";
import {
	entryBlocksOf,
	knowledgeEntryProblem,
	todoEntryProblem,
} from "./entries.ts";
import {
	fenceMask,
	frontmatterEnd,
	isDocumentNote,
	readFrontmatter,
} from "./markdown.ts";
import { readOptionalFile, readOrEmpty, writeFileAtomic } from "./storage.ts";
import { compareText, headingText, splitLines } from "./text.ts";

/** A lint rule: HL1 format, HL2 note description, HL3 note type, HL4 KNOWLEDGE, HL5 TODO, HL6 links, HL7 file names, HL8 temporary file. */
export type LintRule =
	"HL1" | "HL2" | "HL3" | "HL4" | "HL5" | "HL6" | "HL7" | "HL8";

export interface LintFinding {
	/** Relative to the data directory, with `/` separators. */
	readonly path: string;
	/** 1-based; 1 for file-level findings. */
	readonly line: number;
	readonly rule: LintRule;
	readonly message: string;
}

export interface LintResult {
	/** Corrections made by maintenance: each one certain and deleting no content. */
	readonly repaired: LintFinding[];
	/** Problems that need the user's decision. */
	readonly problems: LintFinding[];
	readonly checked: number;
}

/** A wikilink of a file, with the file name it resolves to. */
interface WikiLink {
	readonly line: number;
	/** The link text before any alias or heading, as written in the brackets. */
	readonly target: string;
	/** The last path segment of the target, as written. */
	readonly segment: string;
	/** The file name the segment resolves to: the segment, with `.md` appended when it has no extension. */
	readonly fileName: string;
}

type NamedFiles = ReadonlyMap<string, readonly string[]>;

/** The frontmatter description of a note, or undefined when absent or empty. */
function noteDescription(lines: readonly string[]): string | undefined {
	return readFrontmatter(lines).get(DESCRIPTION_PROPERTY) || undefined;
}

/** The files grouped by lower-cased file name, so that a link or a duplicate name is found without a scan. */
function filesByName(files: readonly string[]): NamedFiles {
	const groups = new Map<string, string[]>();
	for (const path of files) {
		const name = basename(path).toLowerCase();
		groups.set(name, [...(groups.get(name) ?? []), path]);
	}
	return groups;
}

function findingAt(
	path: string,
	line: number,
	rule: LintRule,
	message: string,
): LintFinding {
	return { path, line, rule, message };
}

/** Rebuilds INDEX.md from the document notes; a legacy INDEX.md that does not declare the format is left untouched. */
export async function rebuildIndexFile(
	dataDir: string,
	files: readonly string[],
): Promise<void> {
	const indexPath = join(dataDir, INDEX_FILE);
	const current = await readOptionalFile(indexPath);
	if (
		current !== undefined &&
		readFrontmatter(splitLines(current)).get(FORMAT_PROPERTY) !== FORMAT_VERSION
	)
		return;
	const notes = files.filter(isDocumentNote);
	if (current === undefined && notes.length === 0) return;
	const entries = await Promise.all(
		notes.map(async (path) => {
			const description = noteDescription(
				splitLines(await readOrEmpty(join(dataDir, path))),
			);
			return `- [[${basename(path, ".md")}]] — ${description ?? NO_DESCRIPTION}\n`;
		}),
	);
	const content = `${INDEX_HEADER}${entries.join("")}`;
	if (content !== current) await writeFileAtomic(indexPath, content);
}

// ---------------------------------------------------------------------------
// Repairs
// ---------------------------------------------------------------------------

/** A repair pass over one file: the corrected lines, and the findings of the corrections made. */
interface RepairPass {
	readonly lines: readonly string[];
	readonly findings: LintFinding[];
}

function unchanged(lines: readonly string[]): RepairPass {
	return { lines, findings: [] };
}

/** Each line split at its inline code spans, or undefined for a line inside or opening a fenced code block. */
function splitProse(lines: readonly string[]): (string[] | undefined)[] {
	const masked = fenceMask(lines);
	return lines.map((line, index) =>
		masked[index] ? undefined : line.split(INLINE_CODE_SPLIT),
	);
}

/** Repair: a file without `holocron-format` gets the declaration. Unclosed frontmatter is left for the user. */
function repairFormat(path: string, lines: readonly string[]): RepairPass {
	if (readFrontmatter(lines).has(FORMAT_PROPERTY)) return unchanged(lines);
	const declaration = `${FORMAT_PROPERTY}: ${FORMAT_VERSION}`;
	const finding = findingAt(
		path,
		1,
		"HL1",
		`added "${declaration}" to the frontmatter`,
	);
	if (lines[0]?.trim() !== FRONTMATTER_FENCE) {
		return {
			lines: [FRONTMATTER_FENCE, declaration, FRONTMATTER_FENCE, "", ...lines],
			findings: [finding],
		};
	}
	if (frontmatterEnd(lines) < 0) return unchanged(lines);
	return { lines: lines.toSpliced(1, 0, declaration), findings: [finding] };
}

/** Repair: a KNOWLEDGE or TODO date line with words after the date keeps only the leading YYYY-MM-DD, skipping fenced code blocks. */
function repairDates(path: string, lines: readonly string[]): RepairPass {
	if (path !== FILES.KNOWLEDGE && path !== FILES.TODO) return unchanged(lines);
	const rule: LintRule = path === FILES.KNOWLEDGE ? "HL4" : "HL5";
	const findings: LintFinding[] = [];
	const masked = fenceMask(lines);
	const repaired = lines.map((line, index) => {
		if (masked[index]) return line;
		const match = DATE_LINE_WITH_SUFFIX.exec(line);
		if (match === null || match[1] === undefined) return line;
		findings.push(
			findingAt(path, index + 1, rule, "cut the date line to its YYYY-MM-DD"),
		);
		return match[1];
	});
	return { lines: repaired, findings };
}

/** The wikilink of a bracketed text: its target is the part before any alias bar or heading; undefined when no file name remains. */
function wikiLinkOf(line: number, inner: string): WikiLink | undefined {
	const target = (inner.split(LINK_TARGET_END)[0] ?? "").trim();
	const segment = target.split("/").at(-1) ?? "";
	if (segment === "") return undefined;
	const fileName = FILE_EXTENSION.test(segment) ? segment : `${segment}.md`;
	return { line, target, segment, fileName };
}

/** Repair: a path-form link whose bare file name resolves to exactly one file becomes that bare name. */
function repairLinks(
	path: string,
	lines: readonly string[],
	namedFiles: NamedFiles,
): RepairPass {
	const findings: LintFinding[] = [];
	const rewriteLink = (match: string, inner: string, line: number): string => {
		const link = wikiLinkOf(line, inner);
		if (link === undefined || !link.target.includes("/")) return match;
		if ((namedFiles.get(link.fileName.toLowerCase())?.length ?? 0) !== 1)
			return match;
		findings.push(
			findingAt(
				path,
				line,
				"HL6",
				`rewrote [[${link.target}]] as [[${link.segment}]]`,
			),
		);
		const embedMark = match.startsWith("!") ? "!" : "";
		return `${embedMark}[[${inner.replace(link.target, () => link.segment)}]]`;
	};
	const repaired = splitProse(lines).map((pieces, index) => {
		if (pieces === undefined) return lines[index] ?? "";
		const rewritePiece = (piece: string): string =>
			piece.replace(WIKILINK, (match: string, inner: string) =>
				rewriteLink(match, inner, index + 1),
			);
		return pieces
			.map((piece, position) =>
				position % 2 === 0 ? rewritePiece(piece) : piece,
			)
			.join("");
	});
	return { lines: repaired, findings };
}

/** The certain repairs of one file, applied in order: format, then dates, then links. */
function repairLines(
	path: string,
	lines: readonly string[],
	namedFiles: NamedFiles,
): RepairPass {
	const format = repairFormat(path, lines);
	const dates = repairDates(path, format.lines);
	const links = repairLinks(path, dates.lines, namedFiles);
	return {
		lines: links.lines,
		findings: [...format.findings, ...dates.findings, ...links.findings],
	};
}

/** Applies the certain repairs to every memory file but INDEX.md, which is rebuilt instead; returns the repairs made. */
export async function repairDirectory(
	dataDir: string,
	files: readonly string[],
): Promise<LintFinding[]> {
	const namedFiles = filesByName(files);
	const passes = await Promise.all(
		files
			.filter((path) => path.endsWith(".md") && path !== INDEX_FILE)
			.map(async (path) => {
				const text = await readOrEmpty(join(dataDir, path));
				const pass = repairLines(path, splitLines(text), namedFiles);
				const repairedText = pass.lines.join("\n");
				if (repairedText !== text)
					await writeFileAtomic(join(dataDir, path), repairedText);
				return pass.findings;
			}),
	);
	return passes.flat();
}

// ---------------------------------------------------------------------------
// HL1-HL8
// ---------------------------------------------------------------------------

/** HL1: the frontmatter declares the holocron format. */
function formatProblems(path: string, lines: readonly string[]): LintFinding[] {
	const declared = readFrontmatter(lines).get(FORMAT_PROPERTY);
	if (declared === undefined) {
		return [
			findingAt(
				path,
				1,
				"HL1",
				`missing "${FORMAT_PROPERTY}: ${FORMAT_VERSION}" in the frontmatter`,
			),
		];
	}
	return declared === FORMAT_VERSION
		? []
		: [
				findingAt(
					path,
					1,
					"HL1",
					`unsupported ${FORMAT_PROPERTY} "${declared}"`,
				),
			];
}

/** HL2: a document note has a one-line description of at most NOTE_DESCRIPTION_MAX_CHARS characters. */
function descriptionProblems(
	path: string,
	lines: readonly string[],
): LintFinding[] {
	const description = noteDescription(lines);
	if (description === undefined)
		return [
			findingAt(path, 1, "HL2", 'missing one-line "description" property'),
		];
	if (Array.from(description).length > NOTE_DESCRIPTION_MAX_CHARS) {
		return [
			findingAt(
				path,
				1,
				"HL2",
				`the description is longer than ${NOTE_DESCRIPTION_MAX_CHARS} characters`,
			),
		];
	}
	return [];
}

/** HL3: a document note declares a type among NOTE_TYPES. */
function noteTypeProblems(
	path: string,
	lines: readonly string[],
): LintFinding[] {
	const type = readFrontmatter(lines).get(NOTE_TYPE_PROPERTY);
	if (!type)
		return [
			findingAt(path, 1, "HL3", `missing "${NOTE_TYPE_PROPERTY}" property`),
		];
	const known = NOTE_TYPES.some((candidate) => candidate === type);
	return known
		? []
		: [
				findingAt(
					path,
					1,
					"HL3",
					`"${NOTE_TYPE_PROPERTY}" must be one of ${NOTE_TYPES.join(", ")}`,
				),
			];
}

/** HL4: each KNOWLEDGE entry passes the entry format, and no two entries share a topic. */
function knowledgeProblems(
	path: string,
	lines: readonly string[],
): LintFinding[] {
	const topics = new Set<string>();
	return entryBlocksOf(lines, "KNOWLEDGE").flatMap((block) => {
		const messages: string[] = [];
		const problem = knowledgeEntryProblem(lines.slice(block.start, block.end));
		if (problem !== undefined) messages.push(problem);
		const topic = headingText(block.heading);
		if (topics.has(topic.toLowerCase()))
			messages.push(`two entries share the topic "${topic}"`);
		topics.add(topic.toLowerCase());
		return messages.map((message) =>
			findingAt(path, block.start + 1, "HL4", message),
		);
	});
}

/** HL5: each TODO entry is a `###` heading with a Date line. */
function todoProblems(path: string, lines: readonly string[]): LintFinding[] {
	return entryBlocksOf(lines, "TODO").flatMap((block) => {
		const problem = todoEntryProblem(lines.slice(block.start, block.end));
		return problem === undefined
			? []
			: [findingAt(path, block.start + 1, "HL5", problem)];
	});
}

/** The wikilinks of a file's prose: none inside a fenced code block or an inline code span. */
function wikiLinks(lines: readonly string[]): WikiLink[] {
	return splitProse(lines).flatMap((pieces, index) => {
		if (pieces === undefined) return [];
		return pieces
			.filter((_, position) => position % 2 === 0)
			.flatMap((piece) => [...piece.matchAll(WIKILINK)])
			.flatMap((match) => wikiLinkOf(index + 1, match[1] ?? "") ?? []);
	});
}

/** HL6: each wikilink of a file resolves to exactly one file of the memory directory. */
function linkProblems(
	path: string,
	lines: readonly string[],
	namedFiles: NamedFiles,
): LintFinding[] {
	return wikiLinks(lines).flatMap((link) => {
		const count = namedFiles.get(link.fileName.toLowerCase())?.length ?? 0;
		if (count === 1) return [];
		const message =
			count === 0
				? `unresolved link [[${link.target}]]`
				: `ambiguous link [[${link.target}]]: ${count} files share that name`;
		return [findingAt(path, link.line, "HL6", message)];
	});
}

/** HL7: a file whose name another file shares, in any folder, names the other paths. */
function duplicateNameProblems(
	files: readonly string[],
	namedFiles: NamedFiles,
): LintFinding[] {
	return files.flatMap((path) => {
		const others = (namedFiles.get(basename(path).toLowerCase()) ?? []).filter(
			(other) => other !== path,
		);
		return others.length === 0
			? []
			: [
					findingAt(
						path,
						1,
						"HL7",
						`duplicate file name, also at ${others.join(", ")}`,
					),
				];
	});
}

/** HL8: a document note is not a temporary file: handoffs, review findings and scratch notes stay out of memory. */
function temporaryNameProblems(path: string): LintFinding[] {
	if (!TEMPORARY_FILE_NAME.test(basename(path))) return [];
	return [
		findingAt(
			path,
			1,
			"HL8",
			"temporary file: handoffs, reviews and scratch notes do not belong in memory",
		),
	];
}

/** The rule findings of a root file (HL4 or HL5); any other file gets none. */
function rootFileProblems(
	path: string,
	lines: readonly string[],
): LintFinding[] {
	switch (path) {
		case FILES.KNOWLEDGE:
			return knowledgeProblems(path, lines);
		case FILES.TODO:
			return todoProblems(path, lines);
		default:
			return [];
	}
}

/** The findings that remain in one file after the repairs. */
function fileProblems(
	path: string,
	lines: readonly string[],
	namedFiles: NamedFiles,
): LintFinding[] {
	const noteProblems = isDocumentNote(path)
		? [
				...descriptionProblems(path, lines),
				...noteTypeProblems(path, lines),
				...temporaryNameProblems(path),
			]
		: [];
	return [
		...formatProblems(path, lines),
		...noteProblems,
		...rootFileProblems(path, lines),
		...linkProblems(path, lines, namedFiles),
	];
}

/** Checks the memory files against the holocron norm; `files` are the relative paths from memoryFiles. */
export async function lintDirectory(
	dataDir: string,
	files: readonly string[],
): Promise<{ problems: LintFinding[]; checked: number }> {
	const namedFiles = filesByName(files);
	const markdownFiles = files.filter((path) => path.endsWith(".md"));
	const perFile = await Promise.all(
		markdownFiles.map(async (path) =>
			fileProblems(
				path,
				splitLines(await readOrEmpty(join(dataDir, path))),
				namedFiles,
			),
		),
	);
	return {
		problems: [...perFile.flat(), ...duplicateNameProblems(files, namedFiles)],
		checked: markdownFiles.length,
	};
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

/** One section of the lint report: its findings in path and line order, or `none`. */
function reportSection(
	title: string,
	findings: readonly LintFinding[],
): string[] {
	const lines = [...findings]
		.sort(
			(left, right) =>
				compareText(left.path, right.path) || left.line - right.line,
		)
		.map(
			(found) => `${found.path}:${found.line} ${found.rule} ${found.message}`,
		);
	return [`${title}:`, ...(lines.length > 0 ? lines : ["none"])];
}

/** The lint report: the repaired findings, the findings that need a decision, then a summary line. */
export function formatLintReport({
	repaired,
	problems,
	checked,
}: LintResult): string {
	return [
		...reportSection("repaired", repaired),
		...reportSection("needs decision", problems),
		`holocron lint: ${repaired.length} repaired, ${problems.length} need a decision, ${checked} file(s) checked.`,
	].join("\n");
}
