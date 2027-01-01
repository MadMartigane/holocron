/**
 * In-process MCP contract tests of the Antigravity (`agy`) adapter:
 * `createHolocronServer` over an `InMemoryTransport`, driven by the pinned
 * @modelcontextprotocol/sdk client, against temporary plugin data and memory
 * directories. In-process means the server's write queue is this process's
 * queue (drainable with `barrier()`) and its lint notices go to
 * `process.stderr` (spyable). No test touches real memory or a real
 * `PLUGIN_DATA`.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadConfig, writeConfig } from "../../../src/core/config.ts";
import { enqueueWrite } from "../../../src/core/storage.ts";
import {
	CONTEXT_ARGUMENT,
	TOOL_NAMES,
	configPathFor,
} from "../../../src/adapters/agy/constants.ts";
import { createHolocronServer } from "../../../src/adapters/agy/mcp.ts";
import { saveSessionState } from "../../../src/adapters/agy/state.ts";
import {
	cleanupTempMemories,
	withTempMemory,
} from "../../helpers/temp-memory.ts";

afterAll(cleanupTempMemories);

const SESSION_ID = "agy-contract-session";
const PROMPT = "sauvegarde ce fait";
const TODAY = "2026-12-23";

interface AgySession {
	readonly client: Client;
	readonly pluginDataDir: string;
	readonly memoryDir: string;
	readonly context: Record<string, unknown>;
}

/**
 * An in-process AGY MCP server over a temporary plugin data directory with a
 * captured session state. `problems` adds a document note with two persistent
 * (never auto-repaired) lint problems; `configured: false` leaves the plugin
 * data without configuration so setup can run as the first write.
 */
async function withAgySession(
	run: (session: AgySession) => Promise<void>,
	options: { readonly problems?: boolean; readonly configured?: boolean } = {},
): Promise<void> {
	await withTempMemory(async (pluginDataDir) => {
		await withTempMemory(async (memoryDir) => {
			if (options.configured !== false) {
				await writeConfig(configPathFor(pluginDataDir), memoryDir);
			}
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
			await saveSessionState(pluginDataDir, {
				sessionId: SESSION_ID,
				inputs: [PROMPT],
				armed: false,
				captureValid: true,
			});
			const server = createHolocronServer({ pluginDataDir });
			const [clientTransport, serverTransport] =
				InMemoryTransport.createLinkedPair();
			await server.connect(serverTransport);
			const client = new Client(
				{ name: "holocron-agy-session-test", version: "0.0.0" },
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
						inputs: [PROMPT],
					},
				});
			} finally {
				await client.close();
			}
		});
	});
}

/** The text of the first content block of a tools/call result. */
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

/** A queue barrier: runs after every previously enqueued write and maintenance. */
async function barrier(): Promise<void> {
	await enqueueWrite(async () => undefined);
}

/** The save arguments of the sequential maintenance regression. */
function saveArguments(
	context: Record<string, unknown>,
	entry = `### Contract topic\n- **Decision**: Keep it\n- **Date**: ${TODAY}`,
): Record<string, unknown> {
	return {
		quote: PROMPT,
		file: "KNOWLEDGE",
		entry,
		[CONTEXT_ARGUMENT]: context,
	};
}

describe("holocron agy MCP server", () => {
	test("tools/list discovers the five expected tools", async () => {
		await withAgySession(async ({ client }) => {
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
		});
	});

	test("tools/call: save, edit, forget and lint succeed against the temporary memory", async () => {
		await withAgySession(async ({ client, memoryDir, context }) => {
			const saved = await client.callTool({
				name: TOOL_NAMES.save,
				arguments: saveArguments(context),
			});
			expect((saved as { isError?: boolean }).isError).not.toBe(true);
			expect(textOf(saved)).toBe(
				"holocron · ajouté à KNOWLEDGE.md · Contract topic",
			);
			expect(await readFile(join(memoryDir, "KNOWLEDGE.md"), "utf8")).toContain(
				"### Contract topic",
			);
			const edited = await client.callTool({
				name: TOOL_NAMES.edit,
				arguments: {
					quote: PROMPT,
					file: "KNOWLEDGE",
					heading: "### Contract topic",
					entry: `### Contract topic\n- **Decision**: Changed\n- **Date**: ${TODAY}`,
					[CONTEXT_ARGUMENT]: context,
				},
			});
			expect((edited as { isError?: boolean }).isError).not.toBe(true);
			expect(textOf(edited)).toContain("holocron · remplacé dans KNOWLEDGE.md");
			const forgotten = await client.callTool({
				name: TOOL_NAMES.forget,
				arguments: {
					quote: PROMPT,
					file: "KNOWLEDGE",
					heading: "### Contract topic",
					[CONTEXT_ARGUMENT]: context,
				},
			});
			expect((forgotten as { isError?: boolean }).isError).not.toBe(true);
			expect(textOf(forgotten)).toContain(
				"holocron · supprimé de KNOWLEDGE.md",
			);
			const lint = await client.callTool({
				name: TOOL_NAMES.lint,
				arguments: { [CONTEXT_ARGUMENT]: context },
			});
			expect((lint as { isError?: boolean }).isError).not.toBe(true);
			expect(textOf(lint)).toContain("holocron lint:");
			await barrier();
		});
	});

	test("tools/call: setup stores the typed memory directory", async () => {
		await withAgySession(
			async ({ client, pluginDataDir, memoryDir }) => {
				// The path must be typed as a whole token of a captured input.
				const inputs = [`dossier : ${memoryDir}`];
				await saveSessionState(pluginDataDir, {
					sessionId: SESSION_ID,
					inputs,
					armed: false,
					captureValid: true,
				});
				const context = { kind: "main", sessionId: SESSION_ID, inputs };
				const result = await client.callTool({
					name: TOOL_NAMES.setup,
					arguments: { dataDir: memoryDir, [CONTEXT_ARGUMENT]: context },
				});
				expect((result as { isError?: boolean }).isError).not.toBe(true);
				expect(textOf(result)).toBe(
					`holocron · dossier mémoire : ${memoryDir}`,
				);
				const config = JSON.parse(
					await readFile(configPathFor(pluginDataDir), "utf8"),
				) as { dataDir?: string };
				expect(config.dataDir).toBe(memoryDir);

				const newDir = join(memoryDir, "next-memory");
				const nextInputs = [`dossier : ${newDir}`];
				await saveSessionState(pluginDataDir, {
					sessionId: SESSION_ID,
					inputs: nextInputs,
					armed: false,
					captureValid: true,
				});
				const nextContext = {
					kind: "main",
					sessionId: SESSION_ID,
					inputs: nextInputs,
				};
				const warning = await client.callTool({
					name: TOOL_NAMES.setup,
					arguments: {
						dataDir: newDir,
						[CONTEXT_ARGUMENT]: nextContext,
					},
				});
				expect(isErrorResult(warning)).toBe(false);
				expect(textOf(warning)).toContain("confirmation requise");
				expect(await loadConfig(configPathFor(pluginDataDir))).toEqual({
					dataDir: memoryDir,
				});
				const confirmedInputs = [...nextInputs, "oui"];
				await saveSessionState(pluginDataDir, {
					sessionId: SESSION_ID,
					inputs: confirmedInputs,
					armed: false,
					captureValid: true,
				});
				const confirmed = await client.callTool({
					name: TOOL_NAMES.setup,
					arguments: {
						dataDir: newDir,
						confirm: "oui",
						[CONTEXT_ARGUMENT]: {
							...nextContext,
							inputs: confirmedInputs,
						},
					},
				});
				expect(isErrorResult(confirmed)).toBe(false);
				expect(textOf(confirmed)).toBe(
					`holocron · dossier mémoire : ${newDir}`,
				);
				expect(await loadConfig(configPathFor(pluginDataDir))).toEqual({
					dataDir: newDir,
				});
			},
			{ configured: false },
		);
	});

	test("tools/call: missing, malformed or mismatched context and captureValid:false are refused", async () => {
		await withAgySession(
			async ({ client, pluginDataDir, memoryDir, context }) => {
				// Missing context: fail closed, the reserved argument is named.
				const missing = await client.callTool({
					name: TOOL_NAMES.save,
					arguments: { quote: PROMPT, file: "KNOWLEDGE", entry: "x" },
				});
				expect((missing as { isError?: boolean }).isError).toBe(true);
				expect(textOf(missing)).toContain(CONTEXT_ARGUMENT);
				// Malformed context shape: refused by the canonical core parser.
				const malformed = await client.callTool({
					name: TOOL_NAMES.save,
					arguments: {
						...saveArguments(context),
						[CONTEXT_ARGUMENT]: {
							kind: "bogus",
							sessionId: SESSION_ID,
							inputs: [PROMPT],
						},
					},
				});
				expect((malformed as { isError?: boolean }).isError).toBe(true);
				expect(textOf(malformed)).toContain(
					'context.kind must be "main" or "subagent"',
				);
				// Well-formed but mismatched inputs: refused against stored state.
				const mismatch = await client.callTool({
					name: TOOL_NAMES.save,
					arguments: saveArguments({
						...context,
						inputs: ["fabricated input"],
					}),
				});
				expect((mismatch as { isError?: boolean }).isError).toBe(true);
				expect(textOf(mismatch)).toContain(
					"does not match the stored conversation state",
				);
				// captureValid:false: writes and lint are both refused (F3).
				await saveSessionState(pluginDataDir, {
					sessionId: SESSION_ID,
					inputs: [PROMPT],
					armed: false,
					captureValid: false,
				});
				const invalidSave = await client.callTool({
					name: TOOL_NAMES.save,
					arguments: saveArguments(context),
				});
				expect((invalidSave as { isError?: boolean }).isError).toBe(true);
				expect(textOf(invalidSave)).toContain("did not complete successfully");
				const invalidLint = await client.callTool({
					name: TOOL_NAMES.lint,
					arguments: { [CONTEXT_ARGUMENT]: context },
				});
				expect((invalidLint as { isError?: boolean }).isError).toBe(true);
				expect(textOf(invalidLint)).toContain("did not complete successfully");
				const invalidSetup = await client.callTool({
					name: TOOL_NAMES.setup,
					arguments: {
						dataDir: memoryDir,
						confirm: "oui",
						[CONTEXT_ARGUMENT]: context,
					},
				});
				expect(isErrorResult(invalidSetup)).toBe(true);
				expect(textOf(invalidSetup)).toContain("did not complete successfully");
				// No refusal wrote anything.
				const knowledge = await readFile(
					join(memoryDir, "KNOWLEDGE.md"),
					"utf8",
				).catch(() => "");
				expect(knowledge).not.toContain("### Contract topic");
			},
		);
	});

	test("tools/call: HOLOCRON_ALLOW_WRITES=0 refuses save and lint at the server layer", async () => {
		await withAgySession(async ({ client, memoryDir, context }) => {
			process.env.HOLOCRON_ALLOW_WRITES = "0";
			try {
				const saved = await client.callTool({
					name: TOOL_NAMES.save,
					arguments: saveArguments(context),
				});
				expect((saved as { isError?: boolean }).isError).toBe(true);
				expect(textOf(saved)).toContain("HOLOCRON_ALLOW_WRITES=0");
				const lint = await client.callTool({
					name: TOOL_NAMES.lint,
					arguments: { [CONTEXT_ARGUMENT]: context },
				});
				expect((lint as { isError?: boolean }).isError).toBe(true);
				expect(textOf(lint)).toContain("HOLOCRON_ALLOW_WRITES=0");
				const warning = await client.callTool({
					name: TOOL_NAMES.setup,
					arguments: { dataDir: memoryDir, [CONTEXT_ARGUMENT]: context },
				});
				expect(isErrorResult(warning)).toBe(true);
				expect(textOf(warning)).toContain("HOLOCRON_ALLOW_WRITES=0");
				const confirmation = await client.callTool({
					name: TOOL_NAMES.setup,
					arguments: {
						dataDir: memoryDir,
						confirm: "oui",
						[CONTEXT_ARGUMENT]: context,
					},
				});
				expect(isErrorResult(confirmation)).toBe(true);
				expect(textOf(confirmation)).toContain("HOLOCRON_ALLOW_WRITES=0");
			} finally {
				delete process.env.HOLOCRON_ALLOW_WRITES;
			}
		});
	});

	test("explicit lint then save with an unchanged nonzero problem count: no repeated notice (F4)", async () => {
		await withAgySession(
			async ({ client, memoryDir, context }) => {
				const stderrChunks: string[] = [];
				const spy = spyOn(process.stderr, "write").mockImplementation(
					(chunk: unknown) => {
						stderrChunks.push(String(chunk));
						return true;
					},
				);
				const notices = () =>
					stderrChunks.filter((chunk) => chunk.includes("[holocron:lint]"));
				try {
					// Control: a save without a prior lint reports the new
					// nonzero count once — the spy provably captures notices.
					const first = await client.callTool({
						name: TOOL_NAMES.save,
						arguments: saveArguments(context),
					});
					expect((first as { isError?: boolean }).isError).not.toBe(true);
					await barrier();
					expect(notices()).toHaveLength(1);
					// Explicit lint: the full report is the result (2 persistent
					// problems), and it records the count without a notice.
					const lint = await client.callTool({
						name: TOOL_NAMES.lint,
						arguments: { [CONTEXT_ARGUMENT]: context },
					});
					expect((lint as { isError?: boolean }).isError).not.toBe(true);
					expect(textOf(lint)).toContain("holocron lint:");
					expect(textOf(lint)).toContain("2 need a decision");
					await barrier();
					expect(notices()).toHaveLength(1);
					// Save again: post-write maintenance finds the same count 2,
					// which the explicit lint already recorded on the service
					// session, so no repeated notice is emitted (F4).
					const second = await client.callTool({
						name: TOOL_NAMES.save,
						arguments: saveArguments(
							context,
							`### Second topic\n- **Decision**: Keep it too\n- **Date**: ${TODAY}`,
						),
					});
					expect((second as { isError?: boolean }).isError).not.toBe(true);
					await barrier();
					expect(notices()).toHaveLength(1);
					expect(
						await readFile(join(memoryDir, "KNOWLEDGE.md"), "utf8"),
					).toContain("### Second topic");
				} finally {
					spy.mockRestore();
				}
			},
			{ problems: true },
		);
	});
});
