import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	RealMemoryPathError,
	assertTempMemoryPath,
	cleanupTempMemories,
	createTempMemory,
	isTempMemoryPath,
	withTempMemory,
} from "./temp-memory.ts";

// Last-resort sweep: even a failing test must not leak a temporary memory directory.
afterAll(() => cleanupTempMemories());

test("temp-memory helper: unique tracked directories, cleanup on success and failure, real-path refusal", async () => {
	// createTempMemory makes unique directories and tracks them.
	const first = await createTempMemory();
	const second = await createTempMemory();
	expect(first).not.toBe(second);
	expect(isTempMemoryPath(first)).toBe(true);
	expect(existsSync(first)).toBe(true);
	expect(() => assertTempMemoryPath(first)).not.toThrow();

	// cleanupTempMemories removes every tracked directory.
	await cleanupTempMemories();
	expect(existsSync(first)).toBe(false);
	expect(existsSync(second)).toBe(false);

	// withTempMemory removes its directory when the body succeeds.
	const succeeded = await withTempMemory(async (directory) => {
		expect(existsSync(directory)).toBe(true);
		return directory;
	});
	expect(existsSync(succeeded)).toBe(false);

	// withTempMemory removes its directory when the body fails.
	let failed = "";
	await expect(
		withTempMemory(async (directory) => {
			failed = directory;
			throw new Error("expected failure");
		}),
	).rejects.toThrow("expected failure");
	expect(existsSync(failed)).toBe(false);

	// Real memory paths are refused by pure path logic, without touching the filesystem.
	expect(() => assertTempMemoryPath(join(homedir(), ".omp", "agent"))).toThrow(
		RealMemoryPathError,
	);
	expect(() =>
		assertTempMemoryPath(join(homedir(), "workspace", "VoiceMesh")),
	).toThrow(RealMemoryPathError);
	expect(() => assertTempMemoryPath("/")).toThrow(RealMemoryPathError);
	expect(isTempMemoryPath(join(homedir(), "workspace", "VoiceMesh"))).toBe(
		false,
	);
});
