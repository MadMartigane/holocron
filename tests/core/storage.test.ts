import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { enqueueWrite, writeFileAtomic } from "../../src/core/storage.ts";
import { createTempMemory, removeTempMemory } from "../helpers/temp-memory.ts";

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
});
