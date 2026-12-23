import { describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { writeConfig } from "../../src/core/config.ts";
import type { WriteContext } from "../../src/core/provenance.ts";
import {
	HolocronSession,
	type HolocronOperations,
	setupInstruction,
} from "../../src/core/session.ts";
import { withTempMemory } from "../helpers/temp-memory.ts";

// Ported from the reference session state and startup/rearm behaviour
// (index.ts:1087-1130) and the agent-start disarm transition
// (index.ts:1233-1236): first prompt, clear, compaction, session change and
// agent-start disarm.

const OPERATIONS: HolocronOperations = {
	save: "holocron_save",
	edit: "holocron_edit",
	forget: "holocron_forget",
	setup: "holocron_setup",
	skill: "skill://holocron",
	lintCommand: "/holocron-lint",
};

function mainContext(sessionId = "session-1"): WriteContext {
	return { kind: "main", sessionId, inputs: [] };
}

describe("holocron session startup", () => {
	test("a first prompt without configuration asks for setup", async () => {
		await withTempMemory(async (directory) => {
			const session = new HolocronSession({
				configPath: join(directory, "holocron.json"),
				operations: OPERATIONS,
			});
			await session.start(mainContext(), false);
			const message = await session.startupMessage("bonjour");
			expect(message?.type).toBe("setup");
			expect(message?.content).toBe(setupInstruction("holocron_setup"));
			expect(message?.content).toContain(
				"call holocron_setup with that path exactly as typed",
			);
		});
	});

	test("a first prompt with a ready configuration injects the index", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			await writeConfig(configPath, directory);
			const session = new HolocronSession({
				configPath,
				operations: OPERATIONS,
			});
			await session.start(mainContext(), false);
			const message = await session.startupMessage("bonjour #pof");
			expect(message?.type).toBe("index");
			expect(message?.content).toContain("# holocron");
			expect(message?.content).toContain(`Directory: ${directory}`);
			expect(message?.content).toContain("holocron_save");
		});
	});

	test("an index already in context suppresses the startup message", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			await writeConfig(configPath, directory);
			const session = new HolocronSession({
				configPath,
				operations: OPERATIONS,
			});
			await session.start(mainContext(), true);
			expect(await session.startupMessage("bonjour")).toBeUndefined();
		});
	});

	test("an invalid configuration produces a notice", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			await writeFile(configPath, "not json{", "utf8");
			const session = new HolocronSession({
				configPath,
				operations: OPERATIONS,
			});
			await session.start(mainContext(), false);
			const message = await session.startupMessage("bonjour");
			expect(message?.type).toBe("notice");
			expect(message?.content).toBe(
				`holocron: ${configPath} is unreadable or has no absolute "dataDir". Tell the user in one line, and write no memory.`,
			);
		});
	});

	test("a missing directory produces a notice", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			const missing = join(directory, "no-such-directory");
			await writeConfig(configPath, missing);
			const session = new HolocronSession({
				configPath,
				operations: OPERATIONS,
			});
			await session.start(mainContext(), false);
			const message = await session.startupMessage("bonjour");
			expect(message?.type).toBe("notice");
			expect(message?.content).toBe(
				`holocron: the memory directory ${missing} does not exist. Tell the user in one line, and write no memory until it exists.`,
			);
		});
	});

	test("a subagent session start changes nothing", async () => {
		await withTempMemory(async (directory) => {
			const session = new HolocronSession({
				configPath: join(directory, "holocron.json"),
				operations: OPERATIONS,
			});
			await session.start({ kind: "subagent", sessionId: "sub-1" }, false);
			expect(session.config).toBeNull();
			expect(session.sessionId).toBeUndefined();
			expect(await session.startupMessage("bonjour")).toBeUndefined();
		});
	});
});

describe("holocron session rearm", () => {
	test("clear and compaction re-arm the index", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			await writeConfig(configPath, directory);
			const session = new HolocronSession({
				configPath,
				operations: OPERATIONS,
			});
			// The index is already in context: the first prompt is silent.
			await session.start(mainContext(), true);
			expect(await session.startupMessage("bonjour")).toBeUndefined();
			// A session clear re-arms: the next prompt gets the index again.
			session.rearm();
			expect((await session.startupMessage("bonjour"))?.type).toBe("index");
			// A compaction re-arms the same way.
			session.rearm();
			expect((await session.startupMessage("bonjour"))?.type).toBe("index");
		});
	});

	test("rearm without configuration re-arms the setup instruction", async () => {
		await withTempMemory(async (directory) => {
			const session = new HolocronSession({
				configPath: join(directory, "holocron.json"),
				operations: OPERATIONS,
			});
			await session.start(mainContext(), false);
			expect((await session.startupMessage("bonjour"))?.type).toBe("setup");
			session.rearm();
			expect((await session.startupMessage("bonjour"))?.type).toBe("setup");
		});
	});

	test("a session change reloads the configuration and re-arms", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			await writeConfig(configPath, directory);
			const session = new HolocronSession({
				configPath,
				operations: OPERATIONS,
			});
			await session.start(mainContext("session-a"), false);
			expect(session.sessionId).toBe("session-a");
			expect((await session.startupMessage("bonjour"))?.type).toBe("index");
			// A new session (session switch) starts fresh.
			await session.start(mainContext("session-b"), false);
			expect(session.sessionId).toBe("session-b");
			expect((await session.startupMessage("bonjour"))?.type).toBe("index");
		});
	});

	test("a session change picks up a configuration written meanwhile", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			const session = new HolocronSession({
				configPath,
				operations: OPERATIONS,
			});
			await session.start(mainContext("session-a"), false);
			expect((await session.startupMessage("bonjour"))?.type).toBe("setup");
			await writeConfig(configPath, directory);
			await session.start(mainContext("session-b"), false);
			expect((await session.startupMessage("bonjour"))?.type).toBe("index");
		});
	});
});

describe("holocron session disarm", () => {
	test("disarm after the startup message makes the second prompt silent", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			await writeConfig(configPath, directory);
			const session = new HolocronSession({
				configPath,
				operations: OPERATIONS,
			});
			await session.start(mainContext(), false);
			// The first prompt gets the index.
			expect((await session.startupMessage("bonjour"))?.type).toBe("index");
			// The harness agent-start event disarms the selection.
			session.disarm();
			// The second prompt is silent: the index is not repeated.
			expect(await session.startupMessage("bonjour")).toBeUndefined();
			expect(await session.startupMessage("bonjour")).toBeUndefined();
		});
	});

	test("disarm after the setup instruction makes the second prompt silent", async () => {
		await withTempMemory(async (directory) => {
			const session = new HolocronSession({
				configPath: join(directory, "holocron.json"),
				operations: OPERATIONS,
			});
			await session.start(mainContext(), false);
			expect((await session.startupMessage("bonjour"))?.type).toBe("setup");
			session.disarm();
			// The setup instruction is not repeated on the second prompt.
			expect(await session.startupMessage("bonjour")).toBeUndefined();
		});
	});

	test("rearm followed by disarm is silent again", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			await writeConfig(configPath, directory);
			const session = new HolocronSession({
				configPath,
				operations: OPERATIONS,
			});
			// The index is already in context: the first prompt is silent.
			await session.start(mainContext(), true);
			expect(await session.startupMessage("bonjour")).toBeUndefined();
			// A session clear re-arms: the next prompt gets the index again.
			session.rearm();
			expect((await session.startupMessage("bonjour"))?.type).toBe("index");
			// The agent start disarms: the following prompt is silent again.
			session.disarm();
			expect(await session.startupMessage("bonjour")).toBeUndefined();
			// Like the reference agent_start handler, disarm clears both flags
			// unconditionally, even over a rearm not yet delivered.
			session.rearm();
			session.disarm();
			expect(await session.startupMessage("bonjour")).toBeUndefined();
		});
	});
});

describe("holocron lint notification deduplication", () => {
	test("only a new nonzero problem count is reported", () => {
		const session = new HolocronSession({
			configPath: "/tmp/unused/holocron.json",
			operations: OPERATIONS,
		});
		expect(session.recordMaintenance(0)).toBe(false);
		expect(session.recordMaintenance(2)).toBe(true);
		expect(session.recordMaintenance(2)).toBe(false);
		expect(session.recordMaintenance(0)).toBe(false);
		expect(session.recordMaintenance(3)).toBe(true);
		expect(session.recordMaintenance(1)).toBe(true);
	});
});
