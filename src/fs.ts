import type { Stats } from "node:fs";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
	FORMAT_PROPERTY,
	FORMAT_VERSION,
	FRONTMATTER_FENCE,
	FRONTMATTER_PROPERTY,
	type MemoryFile,
	QUOTED_VALUE,
	TEMPLATE_SECTIONS,
} from "./constants.ts";
import { splitLines } from "./text.ts";

export async function readOptionalFile(path: string): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

export async function readOrEmpty(path: string): Promise<string> {
	return (await readOptionalFile(path)) ?? "";
}

export async function statOrUndefined(path: string): Promise<Stats | undefined> {
	try {
		return await stat(path);
	} catch {
		return undefined;
	}
}

export async function isDirectory(path: string): Promise<boolean> {
	return (await statOrUndefined(path))?.isDirectory() ?? false;
}

let writeQueue: Promise<unknown> = Promise.resolve();

/** Runs `job` after every earlier enqueued write settles; a failed job never blocks later ones. */
export function enqueueWrite<T>(job: () => Promise<T>): Promise<T> {
	const run = writeQueue.then(job, job);
	writeQueue = run.catch(() => undefined);
	return run;
}

/** Writes a temp file beside the target, then renames it over the target: a failed write never truncates memory. */
export async function writeFileAtomic(path: string, content: string): Promise<void> {
	const temp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
	try {
		await writeFile(temp, content, "utf8");
		await rename(temp, path);
	} catch (error) {
		await rm(temp, { force: true }).catch(() => undefined);
		throw error;
	}
}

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
	return lines.findIndex((line, index) => index > 0 && line.trim() === FRONTMATTER_FENCE);
}

/** The frontmatter properties of a file, one quote pair removed from each value; empty when the file has no frontmatter. */
export function readFrontmatter(lines: readonly string[]): ReadonlyMap<string, string> {
	const end = frontmatterEnd(lines);
	if (end < 0) return new Map();
	const properties = new Map<string, string>();
	for (const line of lines.slice(1, end)) {
		const match = FRONTMATTER_PROPERTY.exec(line);
		if (match !== null) properties.set(match[1], match[2].trim().replace(QUOTED_VALUE, "$2"));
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
