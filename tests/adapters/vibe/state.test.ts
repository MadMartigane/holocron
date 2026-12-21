import { afterAll, describe, expect, test } from "bun:test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { sessionsDirFor } from "../../../src/adapters/vibe/constants.ts";
import {
	appendInput,
	emptySessionState,
	loadSessionState,
	recordPersistedMaintenanceDecision,
	saveSessionState,
	stateFileName,
	statePathFor,
} from "../../../src/adapters/vibe/state.ts";
import {
	cleanupTempMemories,
	createTempMemory,
	withTempMemory,
} from "../../helpers/temp-memory.ts";

afterAll(cleanupTempMemories);

// The per-session state of the Vibe adapter lives under PLUGIN_DATA: per-session
// isolation, atomic replacement through the core atomic writer, and no write
// beside the plugin source. Malformed state fails closed (treated as missing).

describe("holocron vibe state paths", () => {
	test("the state file name is a hash: a hostile session id cannot escape the sessions directory", async () => {
		await withTempMemory(async (pluginDataDir) => {
			const hostile = "../../../../etc/passwd";
			const path = statePathFor(pluginDataDir, hostile);
			expect(
				resolve(path).startsWith(resolve(sessionsDirFor(pluginDataDir))),
			).toBe(true);
			expect(stateFileName(hostile)).toMatch(/^[0-9a-f]{64}\.json$/);
			expect(await loadSessionState(pluginDataDir, hostile)).toBeUndefined();
		});
	});

	test("state paths are derived from the plugin data directory only", async () => {
		await withTempMemory(async (pluginDataDir) => {
			expect(statePathFor(pluginDataDir, "s1").startsWith(pluginDataDir)).toBe(
				true,
			);
		});
	});
});

describe("holocron vibe state store", () => {
	test("per-session isolation: two sessions keep separate state", async () => {
		await withTempMemory(async (pluginDataDir) => {
			await saveSessionState(pluginDataDir, {
				...emptySessionState("session-a"),
				inputs: ["prompt of a"],
				armed: false,
			});
			await saveSessionState(pluginDataDir, {
				...emptySessionState("session-b"),
				inputs: ["prompt of b", "second of b"],
				armed: true,
				reportedLintCount: 2,
			});
			const a = await loadSessionState(pluginDataDir, "session-a");
			const b = await loadSessionState(pluginDataDir, "session-b");
			expect(a).toEqual({
				sessionId: "session-a",
				inputs: ["prompt of a"],
				armed: false,
				lastCompactionEntryId: null,
				captureValid: false,
				reportedLintCount: 0,
			});
			expect(b).toEqual({
				sessionId: "session-b",
				inputs: ["prompt of b", "second of b"],
				armed: true,
				lastCompactionEntryId: null,
				captureValid: false,
				reportedLintCount: 2,
			});
			expect(stateFileName("session-a")).not.toBe(stateFileName("session-b"));
		});
	});

	test("atomic replacement: a second save fully replaces the state and leaves no temporary file", async () => {
		await withTempMemory(async (pluginDataDir) => {
			await saveSessionState(pluginDataDir, {
				...emptySessionState("s1"),
				inputs: ["one"],
			});
			await saveSessionState(pluginDataDir, {
				...emptySessionState("s1"),
				inputs: ["one", "two", "three", "four"],
				armed: false,
				reportedLintCount: 3,
			});
			const loaded = await loadSessionState(pluginDataDir, "s1");
			expect(loaded?.inputs).toEqual(["two", "three", "four"]);
			expect(loaded?.armed).toBe(false);
			expect(loaded?.lastCompactionEntryId).toBeNull();
			expect(loaded?.reportedLintCount).toBe(3);
			// The raw file is complete JSON, and the sessions directory holds no
			// leftover temporary file of the atomic writer.
			const raw = await readFile(statePathFor(pluginDataDir, "s1"), "utf8");
			expect(() => JSON.parse(raw)).not.toThrow();
			const entries = await readdir(sessionsDirFor(pluginDataDir));
			expect(entries.filter((name) => name.endsWith(".tmp"))).toEqual([]);
			expect(entries).toHaveLength(1);
		});
	});

	test("malformed state fails closed: unreadable, wrong session, bad shapes", async () => {
		await withTempMemory(async (pluginDataDir) => {
			await saveSessionState(pluginDataDir, emptySessionState("s1"));
			const path = statePathFor(pluginDataDir, "s1");
			// Not JSON at all.
			await writeFile(path, "not json{", "utf8");
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// A state of another session in this file.
			await writeFile(
				path,
				JSON.stringify({ ...emptySessionState("other"), inputs: [] }),
				"utf8",
			);
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// inputs not an array of strings.
			await writeFile(
				path,
				JSON.stringify({
					sessionId: "s1",
					inputs: ["ok", 42],
					armed: true,
					captureValid: true,
					reportedLintCount: 0,
				}),
				"utf8",
			);
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// More inputs than the provenance retains.
			await writeFile(
				path,
				JSON.stringify({
					sessionId: "s1",
					inputs: ["1", "2", "3", "4"],
					armed: true,
					captureValid: true,
					reportedLintCount: 0,
				}),
				"utf8",
			);
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// armed not a boolean.
			await writeFile(
				path,
				JSON.stringify({
					sessionId: "s1",
					inputs: [],
					armed: "yes",
					captureValid: true,
					reportedLintCount: 0,
				}),
				"utf8",
			);
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// reportedLintCount not a number.
			await writeFile(
				path,
				JSON.stringify({
					sessionId: "s1",
					inputs: [],
					armed: true,
					captureValid: true,
					reportedLintCount: "0",
				}),
				"utf8",
			);
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// reportedLintCount not an integer.
			await writeFile(
				path,
				JSON.stringify({
					sessionId: "s1",
					inputs: [],
					armed: true,
					captureValid: true,
					reportedLintCount: 1.5,
				}),
				"utf8",
			);
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// reportedLintCount negative.
			await writeFile(
				path,
				JSON.stringify({
					sessionId: "s1",
					inputs: [],
					armed: true,
					captureValid: true,
					reportedLintCount: -1,
				}),
				"utf8",
			);
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// reportedLintCount missing.
			await writeFile(
				path,
				JSON.stringify({
					sessionId: "s1",
					inputs: [],
					armed: true,
					captureValid: true,
				}),
				"utf8",
			);
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// lastCompactionEntryId not a string or null.
			await writeFile(
				path,
				JSON.stringify({
					sessionId: "s1",
					inputs: [],
					armed: true,
					lastCompactionEntryId: 42,
					captureValid: true,
					reportedLintCount: 0,
				}),
				"utf8",
			);
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// lastCompactionEntryId an object.
			await writeFile(
				path,
				JSON.stringify({
					sessionId: "s1",
					inputs: [],
					armed: true,
					lastCompactionEntryId: { id: "checkpoint-compaction-x" },
					captureValid: true,
					reportedLintCount: 0,
				}),
				"utf8",
			);
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// captureValid missing (a state of an older adapter version): the
			// required field makes the record malformed, so it fails closed.
			await writeFile(
				path,
				JSON.stringify({
					sessionId: "s1",
					inputs: [],
					armed: true,
					lastCompactionEntryId: null,
					reportedLintCount: 0,
				}),
				"utf8",
			);
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// captureValid ill-typed: a string, a number or null all fail closed.
			for (const captureValid of ["yes", 1, null]) {
				await writeFile(
					path,
					JSON.stringify({
						sessionId: "s1",
						inputs: [],
						armed: true,
						lastCompactionEntryId: null,
						captureValid,
						reportedLintCount: 0,
					}),
					"utf8",
				);
				expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			}
			// lastCompactionEntryId missing as well (a state of an older adapter
			// version): both required fields are missing, so it fails closed.
			await writeFile(
				path,
				JSON.stringify({
					sessionId: "s1",
					inputs: [],
					armed: true,
					reportedLintCount: 0,
				}),
				"utf8",
			);
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// A missing session id is refused.
			expect(await loadSessionState(pluginDataDir, "")).toBeUndefined();
		});
	});

	test("appendInput keeps only the last three raw prompts, most recent last", () => {
		let state = emptySessionState("s1");
		for (const prompt of ["p1", "p2", "p3", "p4"]) {
			state = appendInput(state, prompt);
		}
		expect(state.inputs).toEqual(["p2", "p3", "p4"]);
		// appendInput carries the capture validity bit transparently (D1).
		expect(state.captureValid).toBe(false);
	});

	test("lastCompactionEntryId round-trips: a string marker and null both persist", async () => {
		await withTempMemory(async (pluginDataDir) => {
			const entryId = "checkpoint-compaction-abc-123";
			await saveSessionState(pluginDataDir, {
				...emptySessionState("s1"),
				lastCompactionEntryId: entryId,
			});
			expect(
				(await loadSessionState(pluginDataDir, "s1"))?.lastCompactionEntryId,
			).toBe(entryId);
			// The raw file carries the marker.
			const raw = await readFile(statePathFor(pluginDataDir, "s1"), "utf8");
			expect(JSON.parse(raw).lastCompactionEntryId).toBe(entryId);
			// A newer marker fully replaces the previous one.
			await saveSessionState(pluginDataDir, {
				...emptySessionState("s1"),
				lastCompactionEntryId: "checkpoint-compaction-def-456",
			});
			expect(
				(await loadSessionState(pluginDataDir, "s1"))?.lastCompactionEntryId,
			).toBe("checkpoint-compaction-def-456");
			// Null round-trips too.
			await saveSessionState(pluginDataDir, emptySessionState("s1"));
			expect(
				(await loadSessionState(pluginDataDir, "s1"))?.lastCompactionEntryId,
			).toBeNull();
		});
	});

	test("captureValid round-trips: true and false both persist (D1)", async () => {
		await withTempMemory(async (pluginDataDir) => {
			await saveSessionState(pluginDataDir, {
				...emptySessionState("s1"),
				captureValid: true,
			});
			expect((await loadSessionState(pluginDataDir, "s1"))?.captureValid).toBe(
				true,
			);
			// The raw file carries the bit.
			const raw = await readFile(statePathFor(pluginDataDir, "s1"), "utf8");
			expect(JSON.parse(raw).captureValid).toBe(true);
			// False round-trips too (the error-path invalidation of D1).
			await saveSessionState(pluginDataDir, {
				...emptySessionState("s1"),
				inputs: ["prompt"],
				captureValid: false,
			});
			const loaded = await loadSessionState(pluginDataDir, "s1");
			expect(loaded?.captureValid).toBe(false);
			expect(loaded?.inputs).toEqual(["prompt"]);
			expect(
				JSON.parse(await readFile(statePathFor(pluginDataDir, "s1"), "utf8"))
					.captureValid,
			).toBe(false);
		});
	});

	test("no write beside the plugin source: everything lands under the plugin data directory", async () => {
		const pluginRoot = await createTempMemory();
		const pluginDataDir = await createTempMemory();
		try {
			await saveSessionState(pluginDataDir, {
				...emptySessionState("s1"),
				inputs: ["prompt"],
			});
			expect(await readdir(pluginRoot)).toEqual([]);
			const entries = await readdir(pluginDataDir);
			expect(entries).toEqual(["sessions"]);
		} finally {
			await cleanupTempMemories();
		}
	});
});

describe("holocron vibe persisted maintenance decision (D2)", () => {
	test("missing or malformed state: no decision, no state created, bytes unchanged", async () => {
		await withTempMemory(async (pluginDataDir) => {
			// Missing state: no decision and no state file created.
			expect(
				await recordPersistedMaintenanceDecision(pluginDataDir, "s1", 2),
			).toBeUndefined();
			expect(await loadSessionState(pluginDataDir, "s1")).toBeUndefined();
			// Malformed state: no decision, the file bytes stay unchanged.
			await saveSessionState(pluginDataDir, emptySessionState("s1"));
			const path = statePathFor(pluginDataDir, "s1");
			await writeFile(path, "not json{", "utf8");
			const before = await readFile(path, "utf8");
			expect(
				await recordPersistedMaintenanceDecision(pluginDataDir, "s1", 2),
			).toBeUndefined();
			expect(await readFile(path, "utf8")).toBe(before);
		});
	});

	test("one persisted recordMaintenance decision: restore, decide once, save preserving every other field", async () => {
		await withTempMemory(async (pluginDataDir) => {
			await saveSessionState(pluginDataDir, {
				...emptySessionState("s1"),
				inputs: ["prompt"],
				armed: false,
				lastCompactionEntryId: "checkpoint-compaction-x",
				captureValid: true,
				reportedLintCount: 2,
			});
			// Same count as persisted: no new notice, count saved.
			expect(
				await recordPersistedMaintenanceDecision(pluginDataDir, "s1", 2),
			).toBe(false);
			// A new nonzero count: one notice.
			expect(
				await recordPersistedMaintenanceDecision(pluginDataDir, "s1", 3),
			).toBe(true);
			// Zero: never a notice, count reset to 0.
			expect(
				await recordPersistedMaintenanceDecision(pluginDataDir, "s1", 0),
			).toBe(false);
			// Every other field — inputs, armed, compaction marker, captureValid
			// — is preserved; only reportedLintCount was saved.
			expect(await loadSessionState(pluginDataDir, "s1")).toEqual({
				sessionId: "s1",
				inputs: ["prompt"],
				armed: false,
				lastCompactionEntryId: "checkpoint-compaction-x",
				captureValid: true,
				reportedLintCount: 0,
			});
		});
	});

	test("the helper works on the latest state: newer capture fields are never overwritten by an old snapshot", async () => {
		await withTempMemory(async (pluginDataDir) => {
			await saveSessionState(pluginDataDir, {
				...emptySessionState("s1"),
				inputs: ["old"],
				captureValid: true,
				reportedLintCount: 0,
			});
			// Between the operation's maintenance and the decision, another
			// writer updated the state with newer capture fields.
			await saveSessionState(pluginDataDir, {
				...emptySessionState("s1"),
				inputs: ["new prompt"],
				armed: true,
				captureValid: false,
				reportedLintCount: 5,
			});
			const decision = await recordPersistedMaintenanceDecision(
				pluginDataDir,
				"s1",
				5,
			);
			expect(decision).toBe(false); // 5 matches the persisted count
			const state = await loadSessionState(pluginDataDir, "s1");
			// The newer fields survived; only reportedLintCount was saved.
			expect(state?.inputs).toEqual(["new prompt"]);
			expect(state?.armed).toBe(true);
			expect(state?.captureValid).toBe(false);
			expect(state?.reportedLintCount).toBe(5);
		});
	});
});
