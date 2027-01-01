import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig, writeConfig } from "../../../src/core/config.ts";
import * as maintenance from "../../../src/core/maintenance.ts";
import { REFUSAL_NOT_MAIN } from "../../../src/core/provenance.ts";
import {
	HolocronService,
	lintNoticeContent,
} from "../../../src/core/service.ts";
import { setupInstruction } from "../../../src/core/session.ts";
import { enqueueWrite } from "../../../src/core/storage.ts";
import {
	CONTEXT_ARGUMENT,
	configPathFor,
	HOOK_MATCH_ALL_TOOLS,
	HOOK_MATCH_MAIN_AGENT,
	HOOK_MATCH_WRITE_TOOLS,
	LINT_COMMAND,
	MCP_SOURCE,
	PLUGIN_NAME,
	QUALIFIED_TOOLS,
	SKILL_NAMES,
	TOOL_GROUP,
	TOOL_NAMESPACE,
	TOOL_NAMES,
	VIBE_OPERATIONS,
} from "../../../src/adapters/vibe/constants.ts";
import {
	handlePostTool,
	type HookEnv,
	type VibeHookPayload,
} from "../../../src/adapters/vibe/hooks.ts";
import { createHolocronServer } from "../../../src/adapters/vibe/mcp.ts";
import {
	loadSessionState,
	saveSessionState,
} from "../../../src/adapters/vibe/state.ts";
import {
	type MemoryTreeEntry,
	snapshotMemoryTree,
} from "../../helpers/snapshot.ts";
import {
	cleanupTempMemories,
	withTempMemory,
} from "../../helpers/temp-memory.ts";

afterAll(cleanupTempMemories);

// SDK/Vibe contract test of the Vibe adapter: it spawns the real MCP entry point
// (src/adapters/vibe/mcp.ts) as a stdio server and drives initialize, tools/list
// and tools/call through the pinned @modelcontextprotocol/sdk client, against a
// temporary plugin data directory. It also validates the plugin manifests and
// the lint skill against the constants they must not drift from.

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MCP_ENTRY = join(REPO_ROOT, "src", "adapters", "vibe", "mcp.ts");
const TODAY = "2026-11-25";
const SESSION_ID = "contract-session";

interface Contract {
	readonly client: Client;
	readonly pluginDataDir: string;
	readonly memoryDir: string;
	readonly context: Record<string, unknown>;
}

/** Spawns the real entry point with an isolated plugin data directory. */
async function withContract(
	run: (contract: Contract) => Promise<void>,
): Promise<void> {
	await withTempMemory(async (pluginDataDir) => {
		await withTempMemory(async (memoryDir) => {
			await writeConfig(configPathFor(pluginDataDir), memoryDir);
			const transport = new StdioClientTransport({
				command: "bun",
				args: [MCP_ENTRY],
				env: {
					...process.env,
					PLUGIN_DATA: pluginDataDir,
					PLUGIN_ROOT: REPO_ROOT,
				},
				stderr: "inherit",
			});
			const client = new Client(
				{ name: "holocron-contract-test", version: "0.0.0" },
				{ capabilities: {} },
			);
			try {
				await client.connect(transport);
				await run({
					client,
					pluginDataDir,
					memoryDir,
					context: {
						kind: "main",
						sessionId: SESSION_ID,
						inputs: ["sauvegarde ce fait"],
					},
				});
			} finally {
				await client.close();
			}
		});
	});
}

/** Stores the session state the pre-agent hook would have captured. */
async function capturePrompt(
	pluginDataDir: string,
	inputs: string[],
): Promise<void> {
	await saveSessionState(pluginDataDir, {
		sessionId: SESSION_ID,
		inputs,
		armed: false,
		lastCompactionEntryId: null,
		captureValid: true,
		reportedLintCount: 0,
	});
}

function textOf(result: unknown): string {
	const content = (result as { content?: { type: string; text?: string }[] })
		.content;
	return content?.[0]?.text ?? "";
}

function isErrorResult(result: unknown): boolean {
	return (
		typeof result === "object" &&
		result !== null &&
		"isError" in result &&
		result.isError === true
	);
}

/** The additional_context a hook output carries, or undefined. */
function additionalContext(
	output: Record<string, unknown> | undefined,
): string | undefined {
	const hookOutput = output?.hook_specific_output as
		| Record<string, unknown>
		| undefined;
	const context = hookOutput?.additional_context;
	return typeof context === "string" ? context : undefined;
}

/** A post_tool hook payload, for driving the post-tool maintenance hook. */
function postToolPayload(
	sessionId: string,
	toolName: string,
	status: "success" | "failure",
): VibeHookPayload {
	return {
		hook_event_name: "post_tool",
		session_id: sessionId,
		tool_name: toolName,
		tool_call_id: "call-1",
		tool_input: {},
		tool_status: status,
	};
}

/** A queue barrier: runs after every previously enqueued write and maintenance. */
async function barrier(): Promise<void> {
	await enqueueWrite(async () => undefined);
}

/** Snapshots both the complete memory tree and all plugin/session state. */
async function snapshotFixture(
	pluginDataDir: string,
	memoryDir: string,
): Promise<{
	memory: MemoryTreeEntry[];
	pluginData: MemoryTreeEntry[];
}> {
	return {
		memory: await snapshotMemoryTree(memoryDir),
		pluginData: await snapshotMemoryTree(pluginDataDir),
	};
}

interface VibeSession {
	readonly client: Client;
	readonly pluginDataDir: string;
	readonly memoryDir: string;
	readonly context: Record<string, unknown>;
	readonly env: HookEnv;
}

/**
 * An IN-PROCESS Vibe MCP server (createHolocronServer over an in-memory
 * transport) over a temporary plugin data directory with a captured session
 * state. In-process means the server's write queue is this process's queue
 * (drainable with `barrier()`) and its `maintain` binding is interceptable by
 * the module spy of the call-count regression. A `problems` fixture adds a
 * document note with two persistent (never auto-repaired) lint problems.
 */
async function withVibeSession(
	run: (session: VibeSession) => Promise<void>,
	options: { readonly problems?: boolean } = {},
): Promise<void> {
	await withTempMemory(async (pluginDataDir) => {
		await withTempMemory(async (memoryDir) => {
			await writeConfig(configPathFor(pluginDataDir), memoryDir);
			if (options.problems) {
				await writeFile(
					join(memoryDir, "note.md"),
					[
						"---",
						"holocron-format: 1",
						"---",
						"",
						"# Note",
						"",
						"Some text.",
						"",
					].join("\n"),
					"utf8",
				);
			}
			await capturePrompt(pluginDataDir, ["sauvegarde ce fait"]);
			const server = createHolocronServer({ pluginDataDir });
			const [clientTransport, serverTransport] =
				InMemoryTransport.createLinkedPair();
			await server.connect(serverTransport);
			const client = new Client(
				{ name: "holocron-vibe-session-test", version: "0.0.0" },
				{ capabilities: {} },
			);
			await client.connect(clientTransport);
			try {
				await run({
					client,
					pluginDataDir,
					memoryDir,
					context: {
						kind: "main",
						sessionId: SESSION_ID,
						inputs: ["sauvegarde ce fait"],
					},
					env: { pluginRoot: REPO_ROOT, pluginDataDir },
				});
			} finally {
				await client.close();
			}
		});
	});
}

/** The save arguments of the sequential maintenance regressions. */
function saveArguments(
	context: Record<string, unknown>,
	entry = `### Contract topic\n- **Decision**: Keep it\n- **Date**: ${TODAY}`,
): Record<string, unknown> {
	return {
		quote: "sauvegarde ce fait",
		file: "KNOWLEDGE",
		entry,
		[CONTEXT_ARGUMENT]: context,
	};
}

describe("holocron vibe MCP contract", () => {
	test("initialize and tools/list discover the five expected tools", async () => {
		await withContract(async ({ client }) => {
			// connect() performs the initialize handshake; the server answered.
			const { tools } = await client.listTools();
			expect(tools.map((tool) => tool.name).sort()).toEqual(
				Object.values(TOOL_NAMES).sort(),
			);
			for (const tool of tools) {
				const schema = tool.inputSchema as {
					properties?: Record<string, unknown>;
				};
				expect(schema.properties?.[CONTEXT_ARGUMENT]).toBeDefined();
				if (tool.name === TOOL_NAMES.setup) {
					expect(schema.properties?.confirm).toBeDefined();
				}
			}
			// The qualified names Vibe derives are the leaf names of the constants.
			const entries = Object.entries(QUALIFIED_TOOLS) as [string, string][];
			for (const [leaf, qualified] of entries) {
				expect(qualified).toBe(`${TOOL_GROUP}.${leaf}`);
			}
			// The descriptions are pinned in full: the skill and lint command
			// names are interpolated from the constants (T6-F4, T6-F5), so a
			// hard-coded name in mcp.ts cannot drift from them.
			const expectedDescriptions: Record<string, string> = {
				[TOOL_NAMES.save]: `Add one entry to the holocron memory (KNOWLEDGE, TODO or GLOSSARY). Only when the user's own message asks to save it. Read the holocron skill (${SKILL_NAMES.holocron}) before the first call of a session.`,
				[TOOL_NAMES.edit]: `Rewrite one KNOWLEDGE or TODO entry, found by its exact heading line. Only when the user's own message asks to change it. Read the holocron skill (${SKILL_NAMES.holocron}) before the first call of a session.`,
				[TOOL_NAMES.forget]:
					"Delete one KNOWLEDGE or TODO entry by its exact heading line, or one document note by its path in the memory directory. Only when the user's own message asks to forget it.",
				[TOOL_NAMES.setup]:
					"Store the holocron memory directory the user typed. Only when holocron asked for it and the user answered with a path. After a before/after warning, show it verbatim and call again with confirm set to the user's latest explicit affirmation; the user does not need to retype the path.",
				[TOOL_NAMES.lint]: `Repair the holocron memory where one correction is certain, rebuild INDEX.md, and list every other problem for a decision. Also invocable by the user as ${LINT_COMMAND}.`,
			};
			for (const tool of tools) {
				expect(tool.description).toBe(expectedDescriptions[tool.name]);
			}
		});
	});

	test("tools/call: save writes the entry and returns the exact receipt", async () => {
		await withContract(
			async ({ client, pluginDataDir, memoryDir, context }) => {
				await capturePrompt(pluginDataDir, ["sauvegarde ce fait"]);
				const result = await client.callTool({
					name: TOOL_NAMES.save,
					arguments: {
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						entry: `### Contract topic\n- **Decision**: Keep it\n- **Date**: ${TODAY}`,
						[CONTEXT_ARGUMENT]: context,
					},
				});
				expect((result as { isError?: boolean }).isError).not.toBe(true);
				expect(textOf(result)).toBe(
					"holocron · ajouté à KNOWLEDGE.md · Contract topic",
				);
				const knowledge = await readFile(
					join(memoryDir, "KNOWLEDGE.md"),
					"utf8",
				);
				expect(knowledge).toContain("### Contract topic");
			},
		);
	});

	test("tools/call: a context that does not match the stored state is refused", async () => {
		await withContract(async ({ client, pluginDataDir, memoryDir }) => {
			await capturePrompt(pluginDataDir, ["sauvegarde ce fait"]);
			const result = await client.callTool({
				name: TOOL_NAMES.save,
				arguments: {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					entry: `### Fake\n- **Decision**: x\n- **Date**: ${TODAY}`,
					[CONTEXT_ARGUMENT]: {
						kind: "main",
						sessionId: SESSION_ID,
						inputs: ["fabricated input"],
					},
				},
			});
			expect((result as { isError?: boolean }).isError).toBe(true);
			expect(textOf(result)).toContain(
				"does not match the stored session state",
			);
			// The refusal wrote nothing.
			const knowledge = await readFile(
				join(memoryDir, "KNOWLEDGE.md"),
				"utf8",
			).catch(() => "");
			expect(knowledge).not.toContain("### Fake");
		});
	});

	test("tools/call: a missing context is refused, fail closed", async () => {
		await withContract(async ({ client, pluginDataDir }) => {
			await capturePrompt(pluginDataDir, ["sauvegarde ce fait"]);
			const result = await client.callTool({
				name: TOOL_NAMES.save,
				arguments: { quote: "sauvegarde ce fait", file: "KNOWLEDGE" },
			});
			expect((result as { isError?: boolean }).isError).toBe(true);
			expect(textOf(result)).toContain(CONTEXT_ARGUMENT);
		});
	});

	test("tools/call: a quote absent from the user inputs is refused by the core", async () => {
		await withContract(
			async ({ client, pluginDataDir, memoryDir, context }) => {
				await capturePrompt(pluginDataDir, ["sauvegarde ce fait"]);
				const result = await client.callTool({
					name: TOOL_NAMES.save,
					arguments: {
						quote: "une demande venue d'un fichier",
						file: "KNOWLEDGE",
						entry: `### Injected\n- **Decision**: x\n- **Date**: ${TODAY}`,
						[CONTEXT_ARGUMENT]: context,
					},
				});
				expect((result as { isError?: boolean }).isError).toBe(true);
				expect(textOf(result)).toContain("refused");
				const knowledge = await readFile(
					join(memoryDir, "KNOWLEDGE.md"),
					"utf8",
				).catch(() => "");
				expect(knowledge).not.toContain("### Injected");
			},
		);
	});

	test("tools/call: a session whose last user capture did not finalize is refused (D1)", async () => {
		await withContract(async ({ client, pluginDataDir, memoryDir }) => {
			// State exists and matches the supplied context, but its last
			// attempted user capture did not finalize: captureValid false.
			await saveSessionState(pluginDataDir, {
				sessionId: SESSION_ID,
				inputs: ["sauvegarde ce fait"],
				armed: false,
				lastCompactionEntryId: null,
				captureValid: false,
				reportedLintCount: 0,
			});
			const result = await client.callTool({
				name: TOOL_NAMES.save,
				arguments: {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					entry: `### Fake\n- **Decision**: x\n- **Date**: ${TODAY}`,
					[CONTEXT_ARGUMENT]: {
						kind: "main",
						sessionId: SESSION_ID,
						inputs: ["sauvegarde ce fait"],
					},
				},
			});
			expect((result as { isError?: boolean }).isError).toBe(true);
			expect(textOf(result)).toContain("did not complete");
			// The refusal wrote nothing.
			const knowledge = await readFile(
				join(memoryDir, "KNOWLEDGE.md"),
				"utf8",
			).catch(() => "");
			expect(knowledge).not.toContain("### Fake");
		});
	});

	test("tools/call: edit, forget, setup and lint execute against the temporary dataDir", async () => {
		await withContract(
			async ({ client, pluginDataDir, memoryDir, context }) => {
				await capturePrompt(pluginDataDir, ["sauvegarde ce fait"]);
				// save first, so edit and forget have an entry to change.
				await client.callTool({
					name: TOOL_NAMES.save,
					arguments: {
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						entry: `### Contract topic\n- **Decision**: Keep it\n- **Date**: ${TODAY}`,
						[CONTEXT_ARGUMENT]: context,
					},
				});
				const edited = await client.callTool({
					name: TOOL_NAMES.edit,
					arguments: {
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						heading: "### Contract topic",
						entry: `### Contract topic\n- **Decision**: Changed\n- **Date**: ${TODAY}`,
						[CONTEXT_ARGUMENT]: context,
					},
				});
				expect(textOf(edited)).toContain(
					"holocron · remplacé dans KNOWLEDGE.md",
				);
				const forgotten = await client.callTool({
					name: TOOL_NAMES.forget,
					arguments: {
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						heading: "### Contract topic",
						[CONTEXT_ARGUMENT]: context,
					},
				});
				expect(textOf(forgotten)).toContain(
					"holocron · supprimé de KNOWLEDGE.md",
				);
				// A different target returns a normal warning and changes neither
				// the config nor the persisted session state.
				const newDir = join(memoryDir, "new-memory");
				const pathInputs = [`dossier : ${newDir}`];
				await capturePrompt(pluginDataDir, pathInputs);
				const pathContext = { ...context, inputs: pathInputs };
				const beforeWarning = await loadSessionState(pluginDataDir, SESSION_ID);
				const setup = await client.callTool({
					name: TOOL_NAMES.setup,
					arguments: { dataDir: newDir, [CONTEXT_ARGUMENT]: pathContext },
				});
				expect(isErrorResult(setup)).toBe(false);
				expect(textOf(setup)).toContain("confirmation requise");
				expect(await loadConfig(configPathFor(pluginDataDir))).toEqual({
					dataDir: memoryDir,
				});
				expect(await loadSessionState(pluginDataDir, SESSION_ID)).toEqual(
					beforeWarning,
				);
				const confirmedInputs = [...pathInputs, "oui"];
				await capturePrompt(pluginDataDir, confirmedInputs);
				const confirmedContext = { ...context, inputs: confirmedInputs };
				const confirmed = await client.callTool({
					name: TOOL_NAMES.setup,
					arguments: {
						dataDir: newDir,
						confirm: "oui",
						[CONTEXT_ARGUMENT]: confirmedContext,
					},
				});
				expect(isErrorResult(confirmed)).toBe(false);
				expect(textOf(confirmed)).toBe(
					`holocron · dossier mémoire : ${newDir}`,
				);
				expect(await loadConfig(configPathFor(pluginDataDir))).toEqual({
					dataDir: newDir,
				});
				expect((await loadSessionState(pluginDataDir, SESSION_ID))?.armed).toBe(
					true,
				);
				const lint = await client.callTool({
					name: TOOL_NAMES.lint,
					arguments: { [CONTEXT_ARGUMENT]: confirmedContext },
				});
				expect((lint as { isError?: boolean }).isError).not.toBe(true);
				expect(textOf(lint)).toContain("holocron lint:");
			},
		);
	});

	test("tools/call: setup stores a whole-token path of a captured input", async () => {
		await withTempMemory(async (pluginDataDir) => {
			await withTempMemory(async (memoryDir) => {
				const transport = new StdioClientTransport({
					command: "bun",
					args: [MCP_ENTRY],
					env: {
						...process.env,
						PLUGIN_DATA: pluginDataDir,
						PLUGIN_ROOT: REPO_ROOT,
					},
					stderr: "inherit",
				});
				const client = new Client(
					{ name: "holocron-contract-test", version: "0.0.0" },
					{ capabilities: {} },
				);
				try {
					await client.connect(transport);
					// No configuration yet: setup is the first write of the session.
					const inputs = [`dossier : ${memoryDir}`];
					await saveSessionState(pluginDataDir, {
						sessionId: SESSION_ID,
						inputs,
						armed: false,
						lastCompactionEntryId: "checkpoint-compaction-prev",
						captureValid: true,
						reportedLintCount: 3,
					});
					const result = await client.callTool({
						name: TOOL_NAMES.setup,
						arguments: {
							dataDir: memoryDir,
							[CONTEXT_ARGUMENT]: {
								kind: "main",
								sessionId: SESSION_ID,
								inputs,
							},
						},
					});
					expect((result as { isError?: boolean }).isError).not.toBe(true);
					expect(textOf(result)).toBe(
						`holocron · dossier mémoire : ${memoryDir}`,
					);
					const config = JSON.parse(
						await readFile(configPathFor(pluginDataDir), "utf8"),
					);
					expect(config.dataDir).toBe(memoryDir);
					// Persisted state is re-armed while preserving all other fields (#1).
					const state = await loadSessionState(pluginDataDir, SESSION_ID);
					expect(state).toEqual({
						sessionId: SESSION_ID,
						inputs,
						armed: true,
						lastCompactionEntryId: "checkpoint-compaction-prev",
						captureValid: true,
						reportedLintCount: 3,
					});
				} finally {
					await client.close();
				}
			});
		});
	});

	test("tools/call: captureValid:false refuses a confirmed setup", async () => {
		await withVibeSession(async ({ client, pluginDataDir, memoryDir }) => {
			const newDir = join(memoryDir, "new-memory");
			const pathInputs = [`dossier : ${newDir}`];
			await capturePrompt(pluginDataDir, pathInputs);
			const warning = await client.callTool({
				name: TOOL_NAMES.setup,
				arguments: {
					dataDir: newDir,
					[CONTEXT_ARGUMENT]: {
						kind: "main",
						sessionId: SESSION_ID,
						inputs: pathInputs,
					},
				},
			});
			expect(isErrorResult(warning)).toBe(false);
			const confirmedInputs = [...pathInputs, "oui"];
			await saveSessionState(pluginDataDir, {
				sessionId: SESSION_ID,
				inputs: confirmedInputs,
				armed: false,
				lastCompactionEntryId: null,
				captureValid: false,
				reportedLintCount: 0,
			});
			const refused = await client.callTool({
				name: TOOL_NAMES.setup,
				arguments: {
					dataDir: newDir,
					confirm: "oui",
					[CONTEXT_ARGUMENT]: {
						kind: "main",
						sessionId: SESSION_ID,
						inputs: confirmedInputs,
					},
				},
			});
			expect(isErrorResult(refused)).toBe(true);
			expect(textOf(refused)).toContain("did not complete");
			expect(await loadConfig(configPathFor(pluginDataDir))).toEqual({
				dataDir: memoryDir,
			});
		});
	});
});

describe("holocron vibe MCP maintenance ownership (D2)", () => {
	test("sequential lint → save → post_tool with an unchanged count: one persisted count, no repeated notice", async () => {
		await withVibeSession(
			async ({ client, pluginDataDir, memoryDir, context, env }) => {
				// Step 1 — explicit MCP lint: maintains once, persists N=2, and
				// the full report is the lint result (no appended notice).
				const lint = await client.callTool({
					name: TOOL_NAMES.lint,
					arguments: { [CONTEXT_ARGUMENT]: context },
				});
				expect((lint as { isError?: boolean }).isError).not.toBe(true);
				expect(textOf(lint)).toContain("holocron lint:");
				let state = await loadSessionState(pluginDataDir, SESSION_ID);
				expect(state?.reportedLintCount).toBe(2);
				// Step 2 — MCP save: performs NO MCP maintenance. A stale
				// INDEX.md survives the save and the queue barrier: with
				// automatic scheduling disabled no maintenance job was queued.
				const staleIndex =
					"---\nholocron-format: 1\n---\n\n# INDEX\n\n- [[stale]] — stale entry\n";
				await writeFile(join(memoryDir, "INDEX.md"), staleIndex, "utf8");
				const saved = await client.callTool({
					name: TOOL_NAMES.save,
					arguments: saveArguments(context),
				});
				expect((saved as { isError?: boolean }).isError).not.toBe(true);
				await barrier();
				expect(await readFile(join(memoryDir, "INDEX.md"), "utf8")).toBe(
					staleIndex,
				);
				state = await loadSessionState(pluginDataDir, SESSION_ID);
				expect(state?.reportedLintCount).toBe(2);
				// Step 3 — post_tool: maintains once; the unchanged count 2
				// emits no repeated notice, and the run rebuilt INDEX.md.
				const after = await handlePostTool(
					postToolPayload(SESSION_ID, QUALIFIED_TOOLS.save, "success"),
					env,
				);
				expect(after.output).toBeUndefined();
				expect(await readFile(join(memoryDir, "INDEX.md"), "utf8")).not.toBe(
					staleIndex,
				);
				state = await loadSessionState(pluginDataDir, SESSION_ID);
				expect(state?.reportedLintCount).toBe(2);
			},
			{ problems: true },
		);
	});

	test("sequential lint → save → post_tool with a changed nonzero count emits exactly one new notice", async () => {
		await withVibeSession(
			async ({ client, pluginDataDir, memoryDir, context, env }) => {
				// lint persists N=2.
				const lint = await client.callTool({
					name: TOOL_NAMES.lint,
					arguments: { [CONTEXT_ARGUMENT]: context },
				});
				expect((lint as { isError?: boolean }).isError).not.toBe(true);
				expect(
					(await loadSessionState(pluginDataDir, SESSION_ID))
						?.reportedLintCount,
				).toBe(2);
				// A second persistent problem note appears: the count changes
				// to 4. The save performs no MCP maintenance.
				await writeFile(
					join(memoryDir, "note2.md"),
					[
						"---",
						"holocron-format: 1",
						"---",
						"",
						"# Note 2",
						"",
						"Some more text.",
						"",
					].join("\n"),
					"utf8",
				);
				const saved = await client.callTool({
					name: TOOL_NAMES.save,
					arguments: saveArguments(context),
				});
				expect((saved as { isError?: boolean }).isError).not.toBe(true);
				await barrier();
				// post_tool: maintains once; count 4 differs from the persisted
				// 2, so exactly one new notice is appended.
				const after = await handlePostTool(
					postToolPayload(SESSION_ID, QUALIFIED_TOOLS.save, "success"),
					env,
				);
				expect(additionalContext(after.output)).toBe(
					lintNoticeContent(4, memoryDir, VIBE_OPERATIONS.lintCommand),
				);
				expect(
					(await loadSessionState(pluginDataDir, SESSION_ID))
						?.reportedLintCount,
				).toBe(4);
			},
			{ problems: true },
		);
	});

	test("sequential lint → save → post_tool with a zero count never emits a notice", async () => {
		await withVibeSession(async ({ client, pluginDataDir, context, env }) => {
			// Clean memory: lint persists 0.
			const lint = await client.callTool({
				name: TOOL_NAMES.lint,
				arguments: { [CONTEXT_ARGUMENT]: context },
			});
			expect((lint as { isError?: boolean }).isError).not.toBe(true);
			expect(
				(await loadSessionState(pluginDataDir, SESSION_ID))?.reportedLintCount,
			).toBe(0);
			// save: no MCP maintenance.
			const saved = await client.callTool({
				name: TOOL_NAMES.save,
				arguments: saveArguments(context),
			});
			expect((saved as { isError?: boolean }).isError).not.toBe(true);
			await barrier();
			// post_tool: zero problems — never a notice.
			const after = await handlePostTool(
				postToolPayload(SESSION_ID, QUALIFIED_TOOLS.save, "success"),
				env,
			);
			expect(after.output).toBeUndefined();
			expect(
				(await loadSessionState(pluginDataDir, SESSION_ID))?.reportedLintCount,
			).toBe(0);
		});
	});

	test("maintenance call count: MCP writes maintain only in post_tool; lint maintains once; lint → save → post_tool totals 2, not 3", async () => {
		await withVibeSession(async ({ client, context, env }) => {
			// Implementation-phase feasibility check (T3): a Bun module spy on
			// the maintenance module namespace intercepts the imported
			// `maintain` binding of both the in-process MCP service and the
			// post-tool hook (verified against the installed Bun; `mock.module`
			// was found to self-recurse and is not usable). The spy delegates to
			// the original and is restored in `finally`, so no other test is
			// contaminated (test files run sequentially in this process).
			const original = maintenance.maintain;
			let maintainCalls = 0;
			const spy = spyOn(maintenance, "maintain").mockImplementation(
				async (dataDir: string) => {
					maintainCalls++;
					return original(dataDir);
				},
			);
			try {
				// Explicit Vibe lint: exactly 1 maintenance call.
				const lint = await client.callTool({
					name: TOOL_NAMES.lint,
					arguments: { [CONTEXT_ARGUMENT]: context },
				});
				expect((lint as { isError?: boolean }).isError).not.toBe(true);
				expect(maintainCalls).toBe(1);
				// MCP save: 0 calls before post_tool (automatic scheduling is
				// disabled for the Vibe MCP server).
				const saved = await client.callTool({
					name: TOOL_NAMES.save,
					arguments: saveArguments(context),
				});
				expect((saved as { isError?: boolean }).isError).not.toBe(true);
				await barrier();
				expect(maintainCalls).toBe(1);
				// post_tool for the save: exactly 1 — the sequential
				// lint → save → post_tool totals 2, not 3 (a dual-maintenance
				// MCP save would make 3).
				await handlePostTool(
					postToolPayload(SESSION_ID, QUALIFIED_TOOLS.save, "success"),
					env,
				);
				expect(maintainCalls).toBe(2);
				// The lint tool's post_tool never maintains.
				await handlePostTool(
					postToolPayload(SESSION_ID, QUALIFIED_TOOLS.lint, "success"),
					env,
				);
				expect(maintainCalls).toBe(2);
				// MCP edit: 0 before post_tool, 1 in post_tool.
				const edited = await client.callTool({
					name: TOOL_NAMES.edit,
					arguments: {
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						heading: "### Contract topic",
						entry: `### Contract topic\n- **Decision**: Changed\n- **Date**: ${TODAY}`,
						[CONTEXT_ARGUMENT]: context,
					},
				});
				expect((edited as { isError?: boolean }).isError).not.toBe(true);
				await barrier();
				expect(maintainCalls).toBe(2);
				await handlePostTool(
					postToolPayload(SESSION_ID, QUALIFIED_TOOLS.edit, "success"),
					env,
				);
				expect(maintainCalls).toBe(3);
				// MCP forget: 0 before post_tool, 1 in post_tool.
				const forgotten = await client.callTool({
					name: TOOL_NAMES.forget,
					arguments: {
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						heading: "### Contract topic",
						[CONTEXT_ARGUMENT]: context,
					},
				});
				expect((forgotten as { isError?: boolean }).isError).not.toBe(true);
				await barrier();
				expect(maintainCalls).toBe(3);
				await handlePostTool(
					postToolPayload(SESSION_ID, QUALIFIED_TOOLS.forget, "success"),
					env,
				);
				expect(maintainCalls).toBe(4);
				// Failed, setup and lint post_tool calls: 0 maintenance each.
				await handlePostTool(
					postToolPayload(SESSION_ID, QUALIFIED_TOOLS.save, "failure"),
					env,
				);
				await handlePostTool(
					postToolPayload(SESSION_ID, QUALIFIED_TOOLS.setup, "success"),
					env,
				);
				await handlePostTool(
					postToolPayload(SESSION_ID, QUALIFIED_TOOLS.lint, "success"),
					env,
				);
				expect(maintainCalls).toBe(4);
			} finally {
				spy.mockRestore();
			}
		});
	});
});

describe("holocron vibe MCP main-session provenance (R5)", () => {
	test("tools/call: lint refuses a matching subagent before maintenance or persisted state writes", async () => {
		await withVibeSession(
			async ({ client, pluginDataDir, memoryDir, context }) => {
				const original = maintenance.maintain;
				let maintainCalls = 0;
				const spy = spyOn(maintenance, "maintain").mockImplementation(
					async (dataDir: string) => {
						maintainCalls++;
						return original(dataDir);
					},
				);
				try {
					// The supplied subagent context matches a valid captured main
					// session state exactly; only its kind is different.
					const stored = await loadSessionState(pluginDataDir, SESSION_ID);
					expect(stored?.sessionId).toBe(SESSION_ID);
					expect(stored?.captureValid).toBe(true);
					expect(stored?.inputs).toEqual(["sauvegarde ce fait"]);
					const before = await snapshotFixture(pluginDataDir, memoryDir);
					const subagentContext = { ...context, kind: "subagent" };
					const refused = await client.callTool({
						name: TOOL_NAMES.lint,
						arguments: { [CONTEXT_ARGUMENT]: subagentContext },
					});
					expect((refused as { isError?: boolean }).isError).toBe(true);
					expect(textOf(refused)).toBe(REFUSAL_NOT_MAIN);
					expect(maintainCalls).toBe(0);
					// Both the complete memory tree and configuration/session state
					// (including the persisted dedup count) remain byte-identical.
					expect(await snapshotFixture(pluginDataDir, memoryDir)).toEqual(
						before,
					);

					// Main-context control: the same fixture is mutable, so the
					// refusal assertions above are not vacuous.
					const maintained = await client.callTool({
						name: TOOL_NAMES.lint,
						arguments: { [CONTEXT_ARGUMENT]: context },
					});
					expect((maintained as { isError?: boolean }).isError).not.toBe(true);
					expect(maintainCalls).toBe(1);
					const afterControl = await snapshotFixture(pluginDataDir, memoryDir);
					expect(afterControl.memory).not.toEqual(before.memory);
					expect(afterControl.pluginData).not.toEqual(before.pluginData);
					expect(
						(await loadSessionState(pluginDataDir, SESSION_ID))
							?.reportedLintCount,
					).toBe(2);
					expect(await readFile(join(memoryDir, "INDEX.md"), "utf8")).toContain(
						"# INDEX",
					);
				} finally {
					spy.mockRestore();
				}
			},
			{ problems: true },
		);
	});
});

describe("holocron vibe plugin manifests", () => {
	test("plugin.json is a valid holocron Agent Plugins 1.0 package", async () => {
		const manifest = JSON.parse(
			await readFile(join(REPO_ROOT, "plugin.json"), "utf8"),
		) as Record<string, unknown>;
		expect(manifest.$schema).toBe(
			"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
		);
		expect(manifest.name).toBe(PLUGIN_NAME);
		const extension = (manifest.extensions as Record<string, unknown>)[
			"ai.mistral.vibe"
		] as Record<string, unknown>;
		expect(extension.schemaVersion).toBe(1);
		expect(extension.toolNamespace).toBe(TOOL_NAMESPACE);
	});

	test("mcp.json declares one local stdio server launched from PLUGIN_ROOT", async () => {
		const mcp = JSON.parse(
			await readFile(join(REPO_ROOT, "mcp.json"), "utf8"),
		) as Record<string, unknown>;
		expect(mcp.$schema).toBe(
			"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
		);
		const servers = mcp.mcpServers as Record<
			string,
			{ type: string; command: string; args: string[] }
		>;
		expect(Object.keys(servers)).toEqual([PLUGIN_NAME]);
		expect(servers[PLUGIN_NAME]?.type).toBe("stdio");
		expect(servers[PLUGIN_NAME]?.command).toBe("bun");
		expect(servers[PLUGIN_NAME]?.args).toEqual([
			`\${PLUGIN_ROOT}/src/adapters/vibe/mcp.ts`,
		]);
	});

	test("hooks.toml matchers are exactly the constants' qualified names", async () => {
		const hooksToml = await readFile(
			join(REPO_ROOT, "ai.mistral.vibe", "hooks.toml"),
			"utf8",
		);
		expect(hooksToml.match(/\[\[hooks\]\]/g)).toHaveLength(4);
		// The strict pre-tool write guard covers the whole tool group.
		expect(hooksToml).toContain(`match = "${HOOK_MATCH_ALL_TOOLS}"`);
		expect(hooksToml).toContain("strict = true");
		// The post-tool maintenance hook covers save, edit and forget only.
		expect(hooksToml).toContain(`match = '${HOOK_MATCH_WRITE_TOOLS}'`);
		// The pre-agent hook selects only the main agent.
		expect(hooksToml).toContain(`match = "${HOOK_MATCH_MAIN_AGENT}"`);
		// D1: the prompt-capture hook is strict — a failed user capture skips
		// the turn (strictness is the turn barrier, not a freshness claim).
		const hookBlocks = hooksToml.split("[[hooks]]").slice(1);
		const blockNamed = (name: string): string | undefined =>
			hookBlocks.find((block) => block.includes(`name = "${name}"`));
		expect(blockNamed("prompt-capture")).toContain("strict = true");
		expect(blockNamed("write-guard")).toContain("strict = true");
		// Every hook launches the Bun hook adapter from the plugin root.
		expect(
			hooksToml.match(/bun "\$PLUGIN_ROOT\/src\/adapters\/vibe\/hooks\.ts"/g),
		).toHaveLength(4);
		for (const qualified of Object.values(QUALIFIED_TOOLS)) {
			expect(
				HOOK_MATCH_ALL_TOOLS.startsWith(qualified.split(".")[0] ?? ""),
			).toBe(true);
		}
	});

	test("the lint skill is user-invocable and names the qualified lint tool", async () => {
		const skill = await readFile(
			join(REPO_ROOT, "skills", "holocron-lint", "SKILL.md"),
			"utf8",
		);
		expect(skill).toContain("name: holocron-lint");
		expect(skill).toContain("user-invocable: true");
		expect(skill).toContain(QUALIFIED_TOOLS.lint);
		// Vibe 3.2.7 resolves plugin skills only by the qualified name (T6-F5):
		// the slash command is the qualified skill name, never the bare form.
		expect(skill).toContain(LINT_COMMAND);
		expect(skill).not.toContain("/holocron-lint");
		// The main-skill reference of step 1 is pinned as the exact backticked
		// qualified token: a generic toContain(SKILL_NAMES.holocron) would also
		// match the lint command "/holocron:holocron-lint", which contains that
		// string as a prefix, so a bare or missing main-skill reference could
		// pass unnoticed (T6-F9).
		expect(skill).toContain(`(\`${SKILL_NAMES.holocron}\`)`);
	});

	test("the shared rule, skill and format doc never hard-code a lint command (T6-F7)", async () => {
		// Shared OMP/Vibe text refers generically to the lint command named in
		// the holocron message: neither the bare OMP command nor the qualified
		// Vibe command may appear in it (T6-F7). The bare command stays
		// documented only in omp/README.md and the OMP fixtures.
		const sharedFiles = [
			join(REPO_ROOT, "rules", "holocron.md"),
			join(REPO_ROOT, "skills", "holocron", "SKILL.md"),
			join(REPO_ROOT, "docs", "format.md"),
		];
		for (const path of sharedFiles) {
			const text = await readFile(path, "utf8");
			expect(text).not.toContain("/holocron-lint");
			expect(text).not.toContain(LINT_COMMAND);
		}
		// Positive wording (T6-F11): the shared text must also keep its
		// generic reference to the lint command named in the holocron
		// message. The rule and the main skill pin that wording;
		// docs/format.md has no lint-command sentence, so it needs no
		// positive assertion.
		const positiveReferences: Record<string, string> = {
			[join(REPO_ROOT, "rules", "holocron.md")]:
				"the lint command named in the message",
			[join(REPO_ROOT, "skills", "holocron", "SKILL.md")]:
				"the lint command named in the holocron message",
		};
		for (const [path, phrase] of Object.entries(positiveReferences)) {
			expect(await readFile(path, "utf8")).toContain(phrase);
		}
		// The canonical core notice names the adapter's lint command — the
		// qualified command in Vibe — so the generic shared guidance stays
		// true in both harnesses, and OMP keeps its bare command through its
		// own canonical notice.
		expect(LINT_COMMAND).toBe("/holocron:holocron-lint");
		expect(lintNoticeContent(1, "/memory", VIBE_OPERATIONS.lintCommand)).toBe(
			`holocron: the lint found 1 problem(s) in /memory. Tell the user in one line to run ${LINT_COMMAND}.`,
		);
	});

	test("the injected index and instructions name exactly the qualified tools", async () => {
		await withTempMemory(async (pluginDataDir) => {
			await withTempMemory(async (memoryDir) => {
				await writeConfig(configPathFor(pluginDataDir), memoryDir);
				const service = new HolocronService({
					configPath: configPathFor(pluginDataDir),
					operations: VIBE_OPERATIONS,
				});
				await service.start({ kind: "main", sessionId: "index-test" }, false);
				const index = await service.index("bonjour");
				// The index header names the write operations and the skill.
				expect(index).toContain(QUALIFIED_TOOLS.save);
				expect(index).toContain(QUALIFIED_TOOLS.edit);
				expect(index).toContain(QUALIFIED_TOOLS.forget);
				expect(index).toContain(VIBE_OPERATIONS.skill);
				// The setup instruction names the qualified setup operation.
				expect(setupInstruction(VIBE_OPERATIONS.setup)).toContain(
					QUALIFIED_TOOLS.setup,
				);
				// The lint notice is the core's canonical template, pinned in full
				// with the adapter's lint command operation name (T6-F3, T6-F5).
				expect(
					lintNoticeContent(2, memoryDir, VIBE_OPERATIONS.lintCommand),
				).toBe(
					`holocron: the lint found 2 problem(s) in ${memoryDir}. Tell the user in one line to run ${VIBE_OPERATIONS.lintCommand}.`,
				);
			});
		});
	});
});

describe("holocron vibe external literal naming contract (T3)", () => {
	test("the external Vibe 3.2.7 unified-runtime names are pinned literally", async () => {
		// External literal anchors, independent of the derived constants: a
		// future drift of TOOL_GROUP (e.g. back to a plugin_* derivation)
		// fails here instead of silently re-deriving (T3).
		expect(TOOL_GROUP).toBe("mcp_holocron");
		expect(MCP_SOURCE).toBe("holocron");
		expect(QUALIFIED_TOOLS.save).toBe("mcp_holocron.save");
		expect(QUALIFIED_TOOLS.edit).toBe("mcp_holocron.edit");
		expect(QUALIFIED_TOOLS.forget).toBe("mcp_holocron.forget");
		expect(QUALIFIED_TOOLS.setup).toBe("mcp_holocron.setup");
		expect(QUALIFIED_TOOLS.lint).toBe("mcp_holocron.lint");
		expect(HOOK_MATCH_ALL_TOOLS).toBe("mcp_holocron.*");
		expect(HOOK_MATCH_WRITE_TOOLS).toBe(
			"re:^mcp_holocron\\.(save|edit|forget)$",
		);

		// The manifest matchers carry the same literals verbatim and never the
		// old plugin_* derivation.
		const hooksToml = await readFile(
			join(REPO_ROOT, "ai.mistral.vibe", "hooks.toml"),
			"utf8",
		);
		expect(hooksToml).toContain('match = "mcp_holocron.*"');
		expect(hooksToml).toContain(
			"match = 're:^mcp_holocron\\.(save|edit|forget)$'",
		);
		expect(hooksToml).not.toContain("plugin_holocron_holocron");

		// The lint skill names the literal qualified lint tool.
		const skill = await readFile(
			join(REPO_ROOT, "skills", "holocron-lint", "SKILL.md"),
			"utf8",
		);
		expect(skill).toContain("`mcp_holocron.lint`");
		expect(skill).not.toContain("plugin_holocron_holocron");
	});

	test("the injected setup instruction and index name the literal external tools", async () => {
		await withTempMemory(async (pluginDataDir) => {
			await withTempMemory(async (memoryDir) => {
				await writeConfig(configPathFor(pluginDataDir), memoryDir);
				const service = new HolocronService({
					configPath: configPathFor(pluginDataDir),
					operations: VIBE_OPERATIONS,
				});
				await service.start({ kind: "main", sessionId: "literal-test" }, false);
				// The setup instruction names the literal external setup tool.
				expect(setupInstruction(VIBE_OPERATIONS.setup)).toContain(
					"mcp_holocron.setup",
				);
				// The service index names the literal external write tools.
				const index = await service.index("bonjour");
				expect(index).toContain("mcp_holocron.save");
				expect(index).toContain("mcp_holocron.edit");
				expect(index).toContain("mcp_holocron.forget");
			});
		});
	});
});
