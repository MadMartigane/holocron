/**
 * Test-only helpers for isolated holocron memory directories.
 *
 * Every memory directory used by a test is created here, under the operating
 * system temporary directory with the `holocron-test-` prefix, tracked in a
 * module-level set, and removed either by `withTempMemory()` (a `finally`
 * block, so cleanup also happens on failure) or by `cleanupTempMemories()`
 * (call it from `afterAll` as a last-resort sweep).
 *
 * Real memory locations are never read: `assertTempMemoryPath()` is pure path
 * string logic with no filesystem access and refuses any path outside the
 * temporary tree, so the configured `dataDir`, VoiceMesh, and legacy project
 * memories cannot be used by a test by accident.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** Prefix of every temporary memory directory created by this helper. */
export const TEMP_MEMORY_PREFIX = "holocron-test-";

/** Directories created by `createTempMemory()` and not yet removed. */
const trackedDirectories = new Set<string>();

/** Absolute path prefix shared by every temporary memory directory. */
const TEMP_MEMORY_ROOT = join(resolve(tmpdir()), TEMP_MEMORY_PREFIX);

/** Error thrown when a test tries to use a path outside the temporary memory tree. */
export class RealMemoryPathError extends Error {
	constructor(path: string) {
		super(
			`Refusing "${path}": tests may only use temporary directories created by createTempMemory() under ${TEMP_MEMORY_ROOT}*. Real memory locations — the configured dataDir, VoiceMesh, and legacy project memories — are never read or written by tests.`,
		);
		this.name = "RealMemoryPathError";
	}
}

/** Whether `path` lies inside the temporary memory tree (the directory itself or any descendant). Pure string check: no filesystem access. */
export function isTempMemoryPath(path: string): boolean {
	return resolve(path).startsWith(TEMP_MEMORY_ROOT);
}

/** Throws `RealMemoryPathError` unless `path` is inside the temporary memory tree. */
export function assertTempMemoryPath(path: string): void {
	if (!isTempMemoryPath(path)) {
		throw new RealMemoryPathError(resolve(path));
	}
}

/** Creates a unique temporary memory directory and tracks it for cleanup. */
export async function createTempMemory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), TEMP_MEMORY_PREFIX));
	trackedDirectories.add(directory);
	return directory;
}

/** Removes a tracked temporary memory directory and stops tracking it. Refuses any other path. */
export async function removeTempMemory(directory: string): Promise<void> {
	const resolved = resolve(directory);
	if (!trackedDirectories.has(resolved)) {
		throw new RealMemoryPathError(resolved);
	}
	await rm(resolved, { recursive: true, force: true });
	trackedDirectories.delete(resolved);
}

/** Removes every tracked temporary memory directory. Safe to call repeatedly; call from `afterAll`. */
export async function cleanupTempMemories(): Promise<void> {
	const directories = [...trackedDirectories];
	trackedDirectories.clear();
	await Promise.all(
		directories.map((directory) =>
			rm(directory, { recursive: true, force: true }),
		),
	);
}

/** Creates a temporary memory directory, runs `run` with it, and removes it in a `finally` block — on success and on failure alike. */
export async function withTempMemory<T>(
	run: (directory: string) => Promise<T>,
): Promise<T> {
	const directory = await createTempMemory();
	try {
		return await run(directory);
	} finally {
		await removeTempMemory(directory);
	}
}
