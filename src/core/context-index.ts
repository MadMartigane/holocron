/**
 * Context index of the holocron core: prompt scope selection and the injected
 * index text with its scope ranking and budgets.
 *
 * The only filesystem access goes through the small read helpers of storage.ts.
 * The operation and skill names are supplied by the harness adapter as
 * `IndexNames`; the core never hard-codes a harness's qualified tool names.
 */
import { join } from "node:path";
import {
	FILES,
	INDEX_FILE,
	INDEX_LINE_MAX_CHARS,
	INDEX_MAX_BYTES,
	INDEX_MAX_LINES,
	PROMPT_SCOPE_TAG,
} from "./constants.ts";
import {
	behaviourIndexLines,
	knownScopes,
	knowledgeIndexLines,
	todoIndexLines,
	todoSections,
} from "./entries.ts";
import { readOrEmpty, statOrUndefined } from "./storage.ts";
import type { IndexNames } from "./types.ts";
import { ellipsize, splitLines } from "./text.ts";

/** The first `#tag` of the prompt that names one of `scopes`; tags that are no known scope (`#123`, `#fix`) are skipped. */
export function promptScope(
	prompt: string,
	scopes: readonly string[],
): string | undefined {
	const tags = Array.from(
		prompt.toLowerCase().matchAll(PROMPT_SCOPE_TAG),
		(match) => match[1],
	).filter((tag): tag is string => tag !== undefined);
	return tags.find((tag) => scopes.includes(tag));
}

function clipLine(line: string): string {
	return ellipsize(line, INDEX_LINE_MAX_CHARS, INDEX_LINE_MAX_CHARS - 1);
}

function fitsIndexBudget(lines: readonly string[]): boolean {
	return (
		lines.length <= INDEX_MAX_LINES &&
		Buffer.byteLength(lines.join("\n"), "utf8") <= INDEX_MAX_BYTES
	);
}

/** Keeps the header and footer whole and as many body lines as the budget allows, then notes the omission. */
function fitIndex(
	header: readonly string[],
	body: readonly string[],
	footer: readonly string[],
): string[] {
	const everything = [...header, ...body, ...footer];
	if (fitsIndexBudget(everything)) return everything;
	const withOmission = (keptCount: number): string[] => [
		...header,
		...body.slice(0, keptCount),
		`- … ${body.length - keptCount} more lines omitted: read the files below`,
		...footer,
	];
	let keptCount = 0;
	while (
		keptCount < body.length - 1 &&
		fitsIndexBudget(withOmission(keptCount + 1))
	)
		keptCount++;
	return withOmission(keptCount);
}

export async function buildIndex(
	dataDir: string,
	prompt: string,
	names: IndexNames,
): Promise<string> {
	const knowledgeLines = splitLines(
		await readOrEmpty(join(dataDir, FILES.KNOWLEDGE)),
	);
	const todoLines = splitLines(await readOrEmpty(join(dataDir, FILES.TODO)));
	const scopes = knownScopes(knowledgeLines);
	const scope = promptScope(prompt, scopes);
	const hasIndexFile =
		(await statOrUndefined(join(dataDir, INDEX_FILE))) !== undefined;
	const orNone = (lines: string[]): string[] =>
		lines.length > 0 ? lines : ["- none"];

	const header = [
		"# holocron",
		`Directory: ${dataDir}`,
		`Current scope: ${scope ?? "none"}`,
		`Scopes: ${scopes.join(", ") || "none"}`,
		`Write with ${names.save}, change with ${names.edit}, delete with ${names.forget}; formats and reading rules in ${names.skill}.`,
		"",
	];
	const sections = [
		[
			"## Agent behaviour (apply in every session)",
			...orNone(behaviourIndexLines(knowledgeLines)),
		],
		[
			"## KNOWLEDGE (entries)",
			...orNone(knowledgeIndexLines(knowledgeLines, scope)),
		],
		["## TODO (entries)", ...orNone(todoIndexLines(todoLines))],
	];
	const footer = [
		"## Read on demand",
		`- ${join(dataDir, FILES.KNOWLEDGE)}`,
		`- ${join(dataDir, FILES.TODO)} (sections: ${todoSections(todoLines).join(" ; ") || "none"})`,
		`- ${join(dataDir, FILES.GLOSSARY)}`,
		...(hasIndexFile ? [`- ${join(dataDir, INDEX_FILE)}`] : []),
	];
	const body = sections.flatMap((section) => [...section, ""]);
	return fitIndex(
		header.map(clipLine),
		body.map(clipLine),
		footer.map(clipLine),
	).join("\n");
}
