import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProvenanceStore } from "../src/index.ts";

const tempDirs: string[] = [];

async function makeStateDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "holocron-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) await rm(dir, { recursive: true, force: true });
	}
});

describe("ProvenanceStore", () => {
	test("missing state file fails closed", async () => {
		const stateDir = await makeStateDir();
		const store = new ProvenanceStore(stateDir);
		expect(await store.getRecentInputs()).toEqual([]);
		expect(await store.hasQuote("note this down")).toBe(false);
		expect(await store.hasSetupToken("/tmp/mem")).toBe(false);
	});

	test("corrupt JSON state file fails closed without crashing", async () => {
		const stateDir = await makeStateDir();
		const store = new ProvenanceStore(stateDir);
		await writeFile(store.filePath, "{ not valid json", "utf8");
		const originalError = console.error;
		console.error = () => {};
		try {
			expect(await store.getRecentInputs("conv-1")).toEqual([]);
			expect(await store.hasQuote("anything here", "conv-1")).toBe(false);
			expect(await store.hasSetupToken("/tmp/mem", "conv-1")).toBe(false);
		} finally {
			console.error = originalError;
		}
	});

	test("3-message sliding window evicts oldest message on 4th distinct input", async () => {
		const stateDir = await makeStateDir();
		const store = new ProvenanceStore(stateDir);
		await store.recordUserInput("conv-1", "first message", "conv-1:1");
		await store.recordUserInput("conv-1", "second message", "conv-1:2");
		await store.recordUserInput("conv-1", "third message", "conv-1:3");
		await store.recordUserInput("conv-1", "fourth message", "conv-1:4");

		expect(await store.getRecentInputs("conv-1")).toEqual([
			"second message",
			"third message",
			"fourth message",
		]);
		expect(await store.hasQuote("first message", "conv-1")).toBe(false);
		expect(await store.hasQuote("second message", "conv-1")).toBe(true);
	});

	test("duplicate turnKey on same conversation step does not evict older inputs", async () => {
		const stateDir = await makeStateDir();
		const store = new ProvenanceStore(stateDir);
		await store.recordUserInput("conv-1", "first alpha", "conv-1:1");
		await store.recordUserInput("conv-1", "second beta", "conv-1:2");
		await store.recordUserInput("conv-1", "third gamma", "conv-1:3");
		await store.recordUserInput("conv-1", "third gamma retry", "conv-1:3");

		expect(await store.getRecentInputs("conv-1")).toEqual([
			"first alpha",
			"second beta",
			"third gamma",
		]);
		expect(await store.hasQuote("first alpha", "conv-1")).toBe(true);
	});

	test("quote normalization handles accents, curly quotes, backticks, whitespace, and case", async () => {
		const stateDir = await makeStateDir();
		const store = new ProvenanceStore(stateDir);
		await store.recordUserInput("conv-1", "Note l\u2019id\u00e9e   `CI_TEST`  maintenant");

		expect(await store.hasQuote("note l'idee 'ci_test' maintenant", "conv-1")).toBe(true);
		expect(await store.hasQuote("L'IDÉE   'CI_TEST'", "conv-1")).toBe(true);
	});

	test("quote shorter than 4 normalized characters is refused", async () => {
		const stateDir = await makeStateDir();
		const store = new ProvenanceStore(stateDir);
		await store.recordUserInput("conv-1", "abc def");

		expect(await store.hasQuote("abc", "conv-1")).toBe(false);
		expect(await store.hasQuote("a  b", "conv-1")).toBe(false);
		expect(await store.hasQuote("abc ", "conv-1")).toBe(false);
		expect(await store.hasQuote("abcd", "conv-1")).toBe(false);
		expect(await store.hasQuote("abc d", "conv-1")).toBe(true);
	});

	test("multi-conversation isolation keeps session A inputs out of session B", async () => {
		const stateDir = await makeStateDir();
		const store = new ProvenanceStore(stateDir);
		await store.recordUserInput("session-a", "record secret alpha /tmp/alpha");
		await store.recordUserInput("session-b", "ordinary question");

		expect(await store.hasQuote("secret alpha", "session-a")).toBe(true);
		expect(await store.hasQuote("secret alpha", "session-b")).toBe(false);
		expect(await store.hasSetupToken("/tmp/alpha", "session-a")).toBe(true);
		expect(await store.hasSetupToken("/tmp/alpha", "session-b")).toBe(false);
	});

	test("recordLintCount, consumePendingLintNotice, and resetLintNotice deduplicate properly", async () => {
		const stateDir = await makeStateDir();
		const store = new ProvenanceStore(stateDir);
		const dataDir = "/tmp/fake-mem";

		// Initial nonzero count emits notice once
		const first = await store.recordLintCount(2, dataDir);
		expect(first).toBe(`holocron: the lint found 2 problem(s) in ${dataDir}. Tell the user in one line to run holocron_lint.`);

		// Same count does not re-emit
		expect(await store.recordLintCount(2, dataDir)).toBeUndefined();

		// Notice is still pending until consumed
		// Re-trigger with a new count to verify consume clears it
		const second = await store.recordLintCount(3, dataDir);
		expect(second).toContain("3 problem(s)");
		expect(await store.consumePendingLintNotice()).toBe(second);
		expect(await store.consumePendingLintNotice()).toBeUndefined();

		// Zero clears count and pending notice so a future nonzero count notifies again
		await store.recordLintCount(0, dataDir);
		expect(await store.recordLintCount(2, dataDir)).toContain("2 problem(s)");

		// resetLintNotice clears pending notice and stores new count
		await store.resetLintNotice(4);
		expect(await store.consumePendingLintNotice()).toBeUndefined();
		expect(await store.recordLintCount(4, dataDir)).toBeUndefined();
		expect(await store.recordLintCount(5, dataDir)).toContain("5 problem(s)");
	});
});
