import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import holocron, { type OmpInputEvent } from "../../src/adapters/omp/index.ts";
import {
	CONTEXT_ARGUMENT,
	configPathFor,
	QUALIFIED_TOOLS,
	TOOL_NAMES,
} from "../../src/adapters/vibe/constants.ts";
import {
	handlePostTool,
	handlePreAgent,
	handlePreTool,
	handleSessionStart,
	type HookEnv,
	type VibeHookPayload,
} from "../../src/adapters/vibe/hooks.ts";
import { createHolocronServer } from "../../src/adapters/vibe/mcp.ts";
import {
	loadSessionState,
	statePathFor,
} from "../../src/adapters/vibe/state.ts";
import { loadConfig, writeConfig } from "../../src/core/config.ts";
import { FakeContext, FakeOmp, barrier } from "../helpers/fake-omp.ts";
import {
	cleanupTempMemories,
	createTempMemory,
	removeTempMemory,
} from "../helpers/temp-memory.ts";

afterAll(cleanupTempMemories);

// End-to-end proof of sequential cross-harness sharing (T7). ONE new temporary
// memory directory is shared, strictly sequentially, by the OMP adapter, the
// Vibe adapter and the CLI:
//
//   OMP save → Vibe index/read → Vibe edit → CLI lint/INDEX rebuild → OMP forget
//
// No two writers ever run concurrently: every step is awaited, the in-process
// write queue is drained with a barrier between steps, and the CLI lint runs as
// a blocking spawned process while nothing else writes. The Vibe MCP server
// runs in-process (createHolocronServer over an in-memory transport) so its
// writes share this process's write queue and can be drained by the barrier;
// with `autoMaintenance: false` (D2) the MCP server only writes — its
// post-write maintenance belongs solely to the explicit `handlePostTool` call
// below, which runs maintenance directly. Its stdio entry point is covered by
// the contract tests in tests/adapters/vibe/mcp.test.ts. No real memory is
// touched: every directory comes from the temp-memory helper, which refuses any
// path outside its temporary tree, and no adapter-specific format or lint logic
// lives here — every assertion is on bytes, receipts, index text and lint
// reports produced by the shared core.

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CLI_PATH = join(REPO_ROOT, "src", "cli.ts");
const TODAY = "2026-11-25";
const SESSION_ID = "shared-session";

// ---------------------------------------------------------------------------
// Exact expected bytes of the shared memory directory
// ---------------------------------------------------------------------------

/** A valid document note, written directly as a user fixture. */
const NOTE = [
	"---",
	"holocron-format: 1",
	"description: the PoF project note",
	"type: reference",
	"---",
	"",
	"# PoF note",
	"",
	"Some text.",
	"",
].join("\n");

/** KNOWLEDGE.md once its only entry has been forgotten: the bare template. */
const KNOWLEDGE_TEMPLATE = [
	"---",
	"holocron-format: 1",
	"---",
	"",
	"# KNOWLEDGE",
	"",
	"## Entries",
	"",
].join("\n");

const KNOWLEDGE_AFTER_SAVE = [
	"---",
	"holocron-format: 1",
	"---",
	"",
	"# KNOWLEDGE",
	"",
	"## Entries",
	"",
	"### PoF rule",
	"- **Scope**: pof",
	"- **Decision**: Keep the PoF rule",
	`- **Date**: ${TODAY}`,
	"",
].join("\n");

const KNOWLEDGE_AFTER_EDIT = [
	"---",
	"holocron-format: 1",
	"---",
	"",
	"# KNOWLEDGE",
	"",
	"## Entries",
	"",
	"### PoF rule v2",
	"- **Scope**: pof",
	"- **Decision**: Updated PoF decision",
	`- **Date**: ${TODAY}`,
	"",
].join("\n");

/** INDEX.md rebuilt from the document note. */
const INDEX_BYTES = [
	"---",
	"holocron-format: 1",
	"---",
	"",
	"# INDEX",
	"",
	"- [[pof]] — the PoF project note",
	"",
].join("\n");

/** A format-1 INDEX.md with stale content, to prove the CLI rebuild. */
const STALE_INDEX = [
	"---",
	"holocron-format: 1",
	"---",
	"",
	"# INDEX",
	"",
	"- [[stale]] — stale entry",
	"",
].join("\n");

/** The CLI lint report of the clean shared memory (INDEX.md, KNOWLEDGE.md, notes/pof.md). */
const CLEAN_LINT_STDOUT =
	"repaired:\nnone\nneeds decision:\nnone\nholocron lint: 0 repaired, 0 need a decision, 3 file(s) checked.\n";

/** The additional_context a Vibe hook output carries, or undefined. */
function additionalContext(
	output: Record<string, unknown> | undefined,
): string | undefined {
	const hookOutput = output?.hook_specific_output as
		| Record<string, unknown>
		| undefined;
	const context = hookOutput?.additional_context;
	return typeof context === "string" ? context : undefined;
}

/** The first text block of an MCP tool result. */
function textOf(result: unknown): string {
	const content = (result as { content?: { type: string; text?: string }[] })
		.content;
	return content?.[0]?.text ?? "";
}

describe("holocron sequential cross-harness sharing", () => {
	test("one shared directory: OMP save → Vibe index/read → Vibe edit → CLI lint/INDEX rebuild → OMP forget", async () => {
		// The three temporary directories are created up front (T7-F2): one
		// try/finally below removes all of them on success and on failure
		// alike, and the scenario body stays flat instead of nesting three
		// withTempMemory callbacks around it.
		const [memoryDir, agentDir, pluginDataDir] = await Promise.all([
			createTempMemory(),
			createTempMemory(),
			createTempMemory(),
		]);
		try {
			// Fixtures: one document note in the shared memory, and one
			// explicit configuration per harness, both pointing at the
			// same absolute directory.
			await mkdir(join(memoryDir, "notes"), { recursive: true });
			await writeFile(join(memoryDir, "notes", "pof.md"), NOTE, "utf8");
			const ompConfigPath = join(agentDir, "holocron.json");
			await writeConfig(ompConfigPath, memoryDir);
			await writeConfig(configPathFor(pluginDataDir), memoryDir);
			expect(await loadConfig(ompConfigPath)).toEqual({
				dataDir: memoryDir,
			});
			expect(await loadConfig(configPathFor(pluginDataDir))).toEqual({
				dataDir: memoryDir,
			});

			// Load the OMP adapter against the fake API, with
			// PI_CODING_AGENT_DIR pointing at the temporary agent
			// directory (the real OMP configuration is never read).
			const previous = process.env.PI_CODING_AGENT_DIR;
			process.env.PI_CODING_AGENT_DIR = agentDir;
			try {
				const omp = new FakeOmp();
				holocron(omp);
				// The explicit session id keeps this scenario's OMP session
				// distinct from the adapter contract tests' default one.
				const ompCtx = new FakeContext("main", "omp-session-1");
				const env: HookEnv = {
					pluginRoot: REPO_ROOT,
					pluginDataDir,
				};

				// ---------------------------------------------------------
				// Step 1 — OMP save
				// ---------------------------------------------------------
				await omp.emit("session_start", { type: "session_start" }, ompCtx);
				const saveInput: OmpInputEvent = {
					type: "input",
					text: "sauvegarde ce fait",
					source: "interactive",
				};
				await omp.emit("input", saveInput, ompCtx);
				const saved = await omp.callTool(
					"holocron_save",
					{
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						entry: `### PoF rule\n- **Scope**: pof\n- **Decision**: Keep the PoF rule\n- **Date**: ${TODAY}`,
					},
					ompCtx,
				);
				expect(saved.content).toEqual([
					{
						type: "text",
						text: "holocron · ajouté à KNOWLEDGE.md · PoF rule",
					},
				]);
				expect(saved.details).toEqual({ action: "added" });
				await barrier();
				expect(await readFile(join(memoryDir, "KNOWLEDGE.md"), "utf8")).toBe(
					KNOWLEDGE_AFTER_SAVE,
				);
				// The post-write maintenance already rebuilt INDEX.md.
				expect(await readFile(join(memoryDir, "INDEX.md"), "utf8")).toBe(
					INDEX_BYTES,
				);

				// ---------------------------------------------------------
				// Step 2 — Vibe index/read (hooks)
				// ---------------------------------------------------------
				const sessionStart: VibeHookPayload = {
					hook_event_name: "session_start",
					session_id: SESSION_ID,
					source: "startup",
				};
				await handleSessionStart(sessionStart, env);
				const firstPrompt: VibeHookPayload = {
					hook_event_name: "pre_agent",
					session_id: SESSION_ID,
					input_kind: "user",
					prompt: "bonjour #pof",
					agent_name: "default",
					turn_id: "turn-1",
				};
				const first = await handlePreAgent(firstPrompt, env);
				const injected = additionalContext(first.output);
				expect(injected).toBeDefined();
				// The shared rules are injected from the plugin root.
				expect(injected).toContain("the lint command named in the message");
				// The index is the OMP-written memory, read by Vibe.
				expect(injected).toContain(`Directory: ${memoryDir}`);
				// Scope behavior: the first known #tag of the prompt selects
				// the current scope of the shared memory.
				expect(injected).toContain("Current scope: pof");
				expect(injected).toContain("Scopes: pof");
				expect(injected).toContain("- PoF rule [pof] — Keep the PoF rule");
				// The index names exactly the qualified Vibe operations.
				expect(injected).toContain(QUALIFIED_TOOLS.save);
				expect(injected).toContain(QUALIFIED_TOOLS.edit);
				expect(injected).toContain(QUALIFIED_TOOLS.forget);
				// Read on demand: the files behind the index.
				expect(injected).toContain(join(memoryDir, "KNOWLEDGE.md"));
				// Delivery disarms the startup selection; the prompt is
				// captured in the trusted session state under PLUGIN_DATA.
				await first.afterOutput?.();
				const state = await loadSessionState(pluginDataDir, SESSION_ID);
				expect(state?.inputs).toEqual(["bonjour #pof"]);
				expect(existsSync(statePathFor(pluginDataDir, SESSION_ID))).toBe(true);

				// ---------------------------------------------------------
				// Step 3 — Vibe edit (pre-agent capture, pre-tool guard, MCP)
				// ---------------------------------------------------------
				// The user asks for the change: captured without any
				// injection, because the session is disarmed.
				const secondPrompt: VibeHookPayload = {
					...firstPrompt,
					prompt: "modifie ce fait",
					turn_id: "turn-2",
				};
				const second = await handlePreAgent(secondPrompt, env);
				expect(additionalContext(second.output)).toBeUndefined();
				// The strict pre-tool hook overwrites the reserved context
				// argument with the trusted session state.
				const editInput: Record<string, unknown> = {
					quote: "modifie ce fait",
					file: "KNOWLEDGE",
					heading: "### PoF rule",
					entry: `### PoF rule v2\n- **Scope**: pof\n- **Decision**: Updated PoF decision\n- **Date**: ${TODAY}`,
				};
				const guard = await handlePreTool(
					{
						hook_event_name: "pre_tool",
						session_id: SESSION_ID,
						tool_name: QUALIFIED_TOOLS.edit,
						tool_call_id: "call-1",
						tool_input: editInput,
					},
					env,
				);
				const guardOutput = guard.hook_specific_output as
					| Record<string, unknown>
					| undefined;
				const guardedInput = guardOutput?.tool_input as
					| Record<string, unknown>
					| undefined;
				expect(guardedInput).toBeDefined();
				expect(guardedInput?.[CONTEXT_ARGUMENT]).toEqual({
					kind: "main",
					sessionId: SESSION_ID,
					inputs: ["bonjour #pof", "modifie ce fait"],
				});
				// The MCP server executes the edit with the hook-supplied
				// context against the same shared directory.
				const server = createHolocronServer({ pluginDataDir });
				const [clientTransport, serverTransport] =
					InMemoryTransport.createLinkedPair();
				await server.connect(serverTransport);
				const client = new Client(
					{ name: "shared-memory-e2e", version: "0.0.0" },
					{ capabilities: {} },
				);
				await client.connect(clientTransport);
				try {
					const result = await client.callTool({
						name: TOOL_NAMES.edit,
						arguments: guardedInput,
					});
					expect((result as { isError?: boolean }).isError).not.toBe(true);
					expect(textOf(result)).toBe(
						"holocron · remplacé dans KNOWLEDGE.md · PoF rule → PoF rule v2",
					);
				} finally {
					await client.close();
				}
				await barrier();
				// The barrier drains the MCP edit write (the MCP server no
				// longer schedules post-write maintenance — D2); the post-tool
				// hook below is the sole Vibe write-maintenance caller.
				expect(await readFile(join(memoryDir, "KNOWLEDGE.md"), "utf8")).toBe(
					KNOWLEDGE_AFTER_EDIT,
				);
				// The post-tool hook runs maintenance and stays silent on
				// a clean memory (no reportable lint notice).
				const after = await handlePostTool(
					{
						hook_event_name: "post_tool",
						session_id: SESSION_ID,
						tool_name: QUALIFIED_TOOLS.edit,
						tool_call_id: "call-1",
						tool_input: {},
						tool_status: "success",
					},
					env,
				);
				expect(after.output).toBeUndefined();

				// ---------------------------------------------------------
				// Step 4 — CLI lint / INDEX rebuild (separate process)
				// ---------------------------------------------------------
				// Corrupt the format-1 INDEX.md: the CLI run must rebuild
				// it byte-for-byte. Nothing else writes while the blocking
				// spawned process runs.
				await writeFile(join(memoryDir, "INDEX.md"), STALE_INDEX, "utf8");
				const lint = spawnSync(
					process.execPath,
					[CLI_PATH, "lint", memoryDir],
					{ encoding: "utf8" },
				);
				expect(lint.status).toBe(0);
				expect(lint.stdout).toBe(CLEAN_LINT_STDOUT);
				expect(lint.stderr).toBe("");
				expect(await readFile(join(memoryDir, "INDEX.md"), "utf8")).toBe(
					INDEX_BYTES,
				);

				// ---------------------------------------------------------
				// Step 5 — OMP forget
				// ---------------------------------------------------------
				const forgetInput: OmpInputEvent = {
					type: "input",
					text: "oublie ce fait",
					source: "interactive",
				};
				await omp.emit("input", forgetInput, ompCtx);
				const forgotten = await omp.callTool(
					"holocron_forget",
					{
						quote: "oublie ce fait",
						file: "KNOWLEDGE",
						heading: "### PoF rule v2",
					},
					ompCtx,
				);
				expect(forgotten.content).toEqual([
					{
						type: "text",
						text: "holocron · supprimé de KNOWLEDGE.md · PoF rule v2",
					},
				]);
				expect(forgotten.details).toEqual({ action: "deleted" });
				await barrier();

				// ---------------------------------------------------------
				// Final exact state of the shared directory
				// ---------------------------------------------------------
				expect(await readFile(join(memoryDir, "KNOWLEDGE.md"), "utf8")).toBe(
					KNOWLEDGE_TEMPLATE,
				);
				expect(await readFile(join(memoryDir, "INDEX.md"), "utf8")).toBe(
					INDEX_BYTES,
				);
				expect(await readFile(join(memoryDir, "notes", "pof.md"), "utf8")).toBe(
					NOTE,
				);
				// No leftover temporary file, no unexpected message.
				expect((await readdir(memoryDir)).sort()).toEqual([
					"INDEX.md",
					"KNOWLEDGE.md",
					"notes",
				]);
				expect(await readdir(join(memoryDir, "notes"))).toEqual(["pof.md"]);
				expect(omp.sentMessages).toEqual([]);
				expect(ompCtx.notifications).toEqual([]);
			} finally {
				if (previous === undefined) {
					delete process.env.PI_CODING_AGENT_DIR;
				} else {
					process.env.PI_CODING_AGENT_DIR = previous;
				}
			}
		} finally {
			await Promise.all([
				removeTempMemory(memoryDir),
				removeTempMemory(agentDir),
				removeTempMemory(pluginDataDir),
			]);
		}
		// Cleanup: the finally block above removed every temporary directory,
		// on success and on failure alike.
		expect(existsSync(memoryDir)).toBe(false);
		expect(existsSync(agentDir)).toBe(false);
		expect(existsSync(pluginDataDir)).toBe(false);
	});
});
