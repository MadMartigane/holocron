import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	mkdir,
	readdir,
	readFile,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
	enqueueWrite,
	memoryFiles,
	writeFileAtomic,
} from "../../src/core/storage.ts";
import {
	createTempMemory,
	removeTempMemory,
	withTempMemory,
} from "../helpers/temp-memory.ts";

// Ported from holocron.test.ts:43-80 ("holocron write queue");
// assertions unchanged.
//
// Scope note: the write queue serializes the jobs of one JavaScript process
// only (storage.ts). No test here claims reliable inter-process concurrency;
// every test uses its own temporary memory directory.

const CONCURRENT_APPENDS = 20;

const createdDirectories: string[] = [];

afterAll(async () => {
	await Promise.all(
		createdDirectories.map((directory) => removeTempMemory(directory)),
	);
});

describe("holocron write queue", () => {
	let directory = "";

	beforeAll(async () => {
		directory = await createTempMemory();
		createdDirectories.push(directory);
	});

	test("concurrent queued appends lose no line", async () => {
		const file = join(directory, "shared.md");
		await writeFile(file, "", "utf8");
		const appends = Array.from({ length: CONCURRENT_APPENDS }, (_, index) =>
			enqueueWrite(async () => {
				const current = await readFile(file, "utf8");
				await writeFileAtomic(file, `${current}line ${index}\n`);
			}),
		);
		await Promise.all(appends);
		const lines = (await readFile(file, "utf8")).trimEnd().split("\n");
		expect(lines.length).toBe(CONCURRENT_APPENDS);
		expect(new Set(lines).size).toBe(CONCURRENT_APPENDS);
	});

	test("a failed job rejects alone and the next job still runs", async () => {
		const failing = enqueueWrite(async () => {
			throw new Error("boom");
		});
		const following = enqueueWrite(async () => "ran");
		await expect(failing).rejects.toThrow("boom");
		expect(await following).toBe("ran");
	});

	test("writeFileAtomic leaves no temp file behind", async () => {
		const file = join(directory, "atomic.md");
		await writeFileAtomic(file, "content\n");
		const names = await readdir(directory);
		expect(names.some((name) => name.endsWith(".tmp"))).toBe(false);
		expect(await readFile(file, "utf8")).toBe("content\n");
	});

	test("writeFileAtomic failure cleans up temp file and preserves target bytes", async () => {
		await withTempMemory(async (dir) => {
			const target = join(dir, "existing");
			await mkdir(target, { recursive: true });
			// Rename of a file over an existing directory fails with EISDIR/ENOTDIR.
			await expect(writeFileAtomic(target, "replacement\n")).rejects.toThrow();
			const names = await readdir(dir);
			expect(names.some((name) => name.endsWith(".tmp"))).toBe(false);
		});
		await withTempMemory(async (dir) => {
			const target = join(dir, "keep.md");
			await writeFile(target, "original\n", "utf8");
			await expect(
				writeFileAtomic(join(dir, "missing-dir", "keep.md"), "new\n"),
			).rejects.toThrow();
			expect(await readFile(target, "utf8")).toBe("original\n");
		});
	});

	test("concurrent unqueued writeFileAtomic calls all succeed without colliding", async () => {
		await withTempMemory(async (dir) => {
			const target = join(dir, "concurrent.json");
			const payloads = Array.from(
				{ length: 20 },
				(_, index) => `${JSON.stringify({ index, pad: "x".repeat(64) })}\n`,
			);
			await Promise.all(
				payloads.map((content) => writeFileAtomic(target, content)),
			);
			const final = await readFile(target, "utf8");
			expect(payloads).toContain(final);
			const names = await readdir(dir);
			expect(names.some((name) => name.endsWith(".tmp"))).toBe(false);
		});
	});

	test("writeFileAtomic applies optional restrictive mode", async () => {
		await withTempMemory(async (dir) => {
			const target = join(dir, "secret.json");
			await writeFileAtomic(target, "{}\n", { mode: 0o600 });
			const stats = await stat(target);
			expect(stats.mode & 0o777).toBe(0o600);
		});
	});

	test("memoryFiles returns sorted visible regular files, excluding dotfiles and symlinks", async () => {
		await withTempMemory(async (dir) => {
			await withTempMemory(async (outside) => {
				const outsideFile = join(outside, "leak.md");
				await writeFile(outsideFile, "secret\n", "utf8");
				await mkdir(join(dir, "notes"), { recursive: true });
				await mkdir(join(dir, ".obsidian"), { recursive: true });
				await writeFile(join(dir, "b.md"), "b\n", "utf8");
				await writeFile(join(dir, "a.md"), "a\n", "utf8");
				await writeFile(join(dir, "notes", "c.md"), "c\n", "utf8");
				await writeFile(join(dir, ".hidden.md"), "hidden\n", "utf8");
				await writeFile(join(dir, ".obsidian", "config.md"), "cfg\n", "utf8");
				await symlink(outsideFile, join(dir, "link.md"));
				expect(await memoryFiles(dir)).toEqual(["a.md", "b.md", "notes/c.md"]);
			});
		});
	});
});
