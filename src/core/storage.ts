/**
 * Filesystem helpers of the holocron core: read helpers, the in-process write
 * queue, the atomic writer and the recursive memory-file enumeration.
 *
 * Scope of the queue: `enqueueWrite` serializes the jobs of one JavaScript
 * process only. It provides no inter-process lock, conflict detection or
 * reliable concurrent-writer semantics; a memory directory shared by several
 * processes is only safe for sequential use.
 *
 * No adapter import.
 */
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
	lstat,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { compareText } from "./text.ts";

/** Reads a file as UTF-8, or undefined when it does not exist. */
export async function readOptionalFile(
	path: string,
): Promise<string | undefined> {
	try {
		return await readFile(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return undefined;
		throw error;
	}
}

export async function readOrEmpty(path: string): Promise<string> {
	return (await readOptionalFile(path)) ?? "";
}

export async function statOrUndefined(
	path: string,
): Promise<Stats | undefined> {
	try {
		return await stat(path);
	} catch {
		return undefined;
	}
}

export async function lstatOrUndefined(
	path: string,
): Promise<Stats | undefined> {
	try {
		return await lstat(path);
	} catch {
		return undefined;
	}
}

/** True when no segment of a `/`-separated relative path starts with `.`. */
export function isVisiblePath(relativePath: string): boolean {
	return !relativePath.split("/").some((segment) => segment.startsWith("."));
}

export async function isDirectory(path: string): Promise<boolean> {
	return (await statOrUndefined(path))?.isDirectory() ?? false;
}

let writeQueue: Promise<unknown> = Promise.resolve();

/**
 * Runs `job` after every earlier enqueued write settles; a failed job never
 * blocks later ones. The queue is scoped to one JavaScript process: it orders
 * this process's writes only and gives no inter-process guarantee.
 */
export function enqueueWrite<T>(job: () => Promise<T>): Promise<T> {
	const run = writeQueue.then(job, job);
	writeQueue = run.catch(() => undefined);
	return run;
}

/** Writes a temp file beside the target, then renames it over the target: a failed write never truncates memory. */
export async function writeFileAtomic(
	path: string,
	content: string,
	options?: { readonly mode?: number },
): Promise<void> {
	const temp = join(
		dirname(path),
		`.${basename(path)}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`,
	);
	try {
		await writeFile(temp, content, {
			encoding: "utf8",
			flag: "wx",
			...(options?.mode !== undefined ? { mode: options.mode } : {}),
		});
		await rename(temp, path);
	} catch (error) {
		await rm(temp, { force: true }).catch(() => undefined);
		throw error;
	}
}

/** Relative paths of the visible regular non-symlink files under the memory directory, sorted; dot-directories are excluded. */
export async function memoryFiles(dataDir: string): Promise<string[]> {
	const paths = await readdir(dataDir, { recursive: true });
	const visible = paths.filter(isVisiblePath);
	const regular = await Promise.all(
		visible.map(async (path) => {
			const stats = await lstatOrUndefined(join(dataDir, path));
			return stats?.isFile() && !stats.isSymbolicLink() ? path : undefined;
		}),
	);
	return regular
		.filter((path): path is string => path !== undefined)
		.sort(compareText);
}
