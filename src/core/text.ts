/**
 * Pure text helpers of the holocron core: normalization, tokenization and
 * heading/line utilities. No filesystem access, no adapter import.
 */
import { HEADING, MESSAGE_TOKEN, TRAILING_PUNCTUATION } from "./constants.ts";

export function normalize(text: string): string {
	return text
		.normalize("NFD")
		.replace(/\p{M}/gu, "")
		.replace(/[\u2019\u2018\u02bc`]/g, "'")
		.toLowerCase()
		.replace(/\s+/g, " ")
		.trim();
}

/** The tokens of a message: each quoted group as is, each bare word without its trailing punctuation. */
export function messageTokens(text: string): string[] {
	return Array.from(
		text.matchAll(MESSAGE_TOKEN),
		([, double, backtick, guillemets, bare]) => {
			const quoted = double ?? backtick ?? guillemets;
			return quoted ?? bare?.replace(TRAILING_PUNCTUATION, "") ?? "";
		},
	);
}

export function splitLines(text: string): string[] {
	return text.split("\n");
}

export function firstLine(text: string): string {
	return text.split("\n")[0] ?? "";
}

/** Strips the leading heading markers, table bars and spaces of a line. */
export function withoutMarkers(line: string): string {
	return line.replace(/^[#|\s]+/, "");
}

export function headingText(line: string): string {
	return withoutMarkers(line).trim();
}

/** Heading level of a line: 0 when the line is not a heading (or is absent). */
export function headingLevel(line: string | undefined): number {
	if (line === undefined) return 0;
	return HEADING.exec(line.trim())?.[1]?.length ?? 0;
}

/** Cuts text longer than `threshold` characters down to its first `keep` characters plus an ellipsis. */
export function ellipsize(
	text: string,
	threshold: number,
	keep: number,
): string {
	const characters = Array.from(text);
	return characters.length > threshold
		? `${characters.slice(0, keep).join("")}…`
		: text;
}

export function compareText(left: string, right: string): number {
	if (left < right) return -1;
	return left > right ? 1 : 0;
}

export function nonBlank(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

/** The text of a required field: a blank value is refused. */
export function requiredText(value: string | undefined, field: string): string {
	const text = nonBlank(value);
	if (text === undefined) throw new Error(`holocron: give ${field}.`);
	return text;
}

/** Extracts a human-readable message from an unknown thrown value. */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
