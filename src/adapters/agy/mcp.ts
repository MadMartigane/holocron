/**
 * MCP stdio server of the holocron Antigravity (`agy`) plugin: five thin
 * tools over `src/core/service.ts` — `holocron_save`, `holocron_edit`,
 * `holocron_forget`, `holocron_setup`, and `holocron_lint`.
 *
 * Every tool accepts the reserved `__holocron_context` argument supplied by
 * the `PreToolUse` hook (`overwrite`). This server independently verifies that
 * the context matches the persisted state under `PLUGIN_DATA/sessions/` and
 * that `captureValid` is `true` for every tool — save/edit/forget/setup write
 * memory and lint repairs files and rebuilds INDEX.md, so all five are writes
 * (F3) — even if the user-level hook fails open on a crash, the MCP server
 * fails closed.
 *
 * Unlike Vibe (which delegates post-write maintenance to `post_tool`), `agy`'s
 * `PostToolUse` `overwriteResult` replaces the whole tool result without
 * receiving the original receipt. This adapter therefore keeps
 * `autoMaintenance: true` and runs maintenance inside the MCP server, logging
 * any core lint notification to stderr while preserving receipts verbatim.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
	asRecord,
	entryFileOf,
	memoryFileOf,
	optionalString,
	parseWriteContext,
	requiredString,
} from "../../core/input.ts";
import { assertMainSession, type WriteContext } from "../../core/provenance.ts";
import {
	type EditInput,
	type ForgetInput,
	HolocronService,
	type SaveInput,
	type SetupInput,
} from "../../core/service.ts";
import { errorMessage } from "../../core/text.ts";
import {
	AGY_OPERATIONS,
	CONTEXT_ARGUMENT,
	LINT_COMMAND,
	PLUGIN_NAME,
	TOOL_NAMES,
	configPathFor,
	findPluginRoot,
} from "./constants.ts";
import { loadSessionState } from "./state.ts";

const SERVER_VERSION = "0.1.0";
const ERROR_PREFIX = "holocron";

const CONTEXT_SCHEMA = {
	type: "object",
	description:
		"Trusted write context. Overwritten by the holocron PreToolUse hook from the stored conversation state — do not fill it yourself.",
	properties: {
		kind: { type: "string", enum: ["main", "subagent"] },
		sessionId: { type: "string" },
		inputs: { type: "array", items: { type: "string" } },
	},
} as const;

const TOOL_DEFINITIONS = [
	{
		name: TOOL_NAMES.save,
		description:
			"Save one new entry in holocron memory (KNOWLEDGE, TODO or GLOSSARY). Only on the user's explicit request or after they confirmed a proposal.",
		inputSchema: {
			type: "object",
			properties: {
				quote: {
					type: "string",
					description:
						"Verbatim excerpt of the user's message that asks for the save, request words included.",
				},
				file: {
					type: "string",
					enum: ["KNOWLEDGE", "TODO", "GLOSSARY"],
					description: "Target memory file.",
				},
				entry: {
					type: "string",
					description: "Full formatted entry (or glossary table row).",
				},
				section: {
					type: "string",
					description: "Exact `## ` heading line for TODO or GLOSSARY.",
				},
				[CONTEXT_ARGUMENT]: CONTEXT_SCHEMA,
			},
			required: ["quote", "file", "entry"],
		},
	},
	{
		name: TOOL_NAMES.edit,
		description:
			"Rewrite one existing entry in KNOWLEDGE or TODO memory. Only on the user's explicit request.",
		inputSchema: {
			type: "object",
			properties: {
				quote: {
					type: "string",
					description:
						"Verbatim excerpt of the user's message that asks for the edit, request words included.",
				},
				file: {
					type: "string",
					enum: ["KNOWLEDGE", "TODO"],
					description: "Target memory file.",
				},
				heading: {
					type: "string",
					description: "Exact heading line of the entry to rewrite.",
				},
				entry: {
					type: "string",
					description: "Full replacement entry in the same format.",
				},
				[CONTEXT_ARGUMENT]: CONTEXT_SCHEMA,
			},
			required: ["quote", "file", "heading", "entry"],
		},
	},
	{
		name: TOOL_NAMES.forget,
		description:
			"Delete one KNOWLEDGE/TODO entry or one document note from holocron memory. Only on the user's explicit request.",
		inputSchema: {
			type: "object",
			properties: {
				quote: {
					type: "string",
					description:
						"Verbatim excerpt of the user's message that asks for the deletion, request words included.",
				},
				file: {
					type: "string",
					enum: ["KNOWLEDGE", "TODO"],
					description: "Memory file of the entry (with heading).",
				},
				heading: {
					type: "string",
					description: "Exact heading line of the entry to delete (with file).",
				},
				note: {
					type: "string",
					description:
						"Path of a document note relative to the memory directory (instead of file and heading).",
				},
				[CONTEXT_ARGUMENT]: CONTEXT_SCHEMA,
			},
			required: ["quote"],
		},
	},
	{
		name: TOOL_NAMES.setup,
		description:
			"Store the holocron memory directory the user typed. Only when holocron asked for it and the user answered with a path. After a before/after warning, show it verbatim and call again with confirm set to the user's latest explicit affirmation; the user does not need to retype the path.",
		inputSchema: {
			type: "object",
			properties: {
				dataDir: {
					type: "string",
					description: "The path exactly as the user typed it.",
				},
				confirm: {
					type: "string",
					description:
						"The user's latest explicit affirmation, exactly as typed, after a before/after warning.",
				},
				[CONTEXT_ARGUMENT]: CONTEXT_SCHEMA,
			},
			required: ["dataDir"],
		},
	},
	{
		name: TOOL_NAMES.lint,
		description: `Repair the holocron memory where one correction is certain, rebuild INDEX.md, and list every other problem for a decision. Tool name: ${LINT_COMMAND}.`,
		inputSchema: {
			type: "object",
			properties: {
				[CONTEXT_ARGUMENT]: CONTEXT_SCHEMA,
			},
		},
	},
] as const;

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }] };
}

function sameInputs(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	return a.every((value, index) => value === b[index]);
}

async function trustedContext(
	pluginDataDir: string,
	raw: unknown,
): Promise<WriteContext> {
	// Keep the specific missing-argument refusal; the context shape itself is
	// validated by the canonical core parser instead of a local copy (F2).
	if (asRecord(raw) === undefined) {
		throw new Error(
			`holocron: refused — the ${CONTEXT_ARGUMENT} argument is required; the PreToolUse hook must supply it from the stored conversation state.`,
		);
	}
	const supplied = parseWriteContext(raw, ERROR_PREFIX);
	const state = await loadSessionState(pluginDataDir, supplied.sessionId);
	if (state === undefined) {
		throw new Error(
			"holocron: refused — no trusted session state matches context.sessionId.",
		);
	}
	if (!state.captureValid) {
		throw new Error(
			"holocron: refused — the last user prompt capture did not complete successfully.",
		);
	}
	if (!sameInputs(supplied.inputs, state.inputs)) {
		throw new Error(
			"holocron: refused — context.inputs does not match the stored conversation state.",
		);
	}
	const context: WriteContext = {
		kind: supplied.kind,
		sessionId: state.sessionId,
		inputs: [...state.inputs],
	};
	assertMainSession(context);
	return context;
}

function assertWritesAllowed(): void {
	if (process.env.HOLOCRON_ALLOW_WRITES === "0") {
		throw new Error(
			"holocron: refused — writes are disabled by HOLOCRON_ALLOW_WRITES=0.",
		);
	}
}

/** Creates the holocron MCP server for Antigravity over one `PLUGIN_DATA`. */
export function createHolocronServer(options: {
	readonly pluginDataDir: string;
}): Server {
	const { pluginDataDir } = options;
	const service = new HolocronService({
		configPath: configPathFor(pluginDataDir),
		operations: AGY_OPERATIONS,
		autoMaintenance: true,
		notify: (message) => {
			process.stderr.write(`[holocron:${message.type}] ${message.content}\n`);
		},
	});
	const server = new Server(
		{ name: PLUGIN_NAME, version: SERVER_VERSION },
		{ capabilities: { tools: {} } },
	);
	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: TOOL_DEFINITIONS.map((tool) => ({
			name: tool.name,
			description: tool.description,
			inputSchema: tool.inputSchema,
		})),
	}));
	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const { name, arguments: rawArgs } = request.params;
		const args = asRecord(rawArgs) ?? {};
		try {
			switch (name) {
				case TOOL_NAMES.save: {
					assertWritesAllowed();
					const context = await trustedContext(
						pluginDataDir,
						args[CONTEXT_ARGUMENT],
					);
					const input: SaveInput = {
						quote: requiredString(args, "quote", ERROR_PREFIX),
						file: memoryFileOf(args.file, ERROR_PREFIX),
						entry: requiredString(args, "entry", ERROR_PREFIX),
						section: optionalString(args, "section", ERROR_PREFIX),
					};
					return textResult(await service.save(context, input));
				}
				case TOOL_NAMES.edit: {
					assertWritesAllowed();
					const context = await trustedContext(
						pluginDataDir,
						args[CONTEXT_ARGUMENT],
					);
					const input: EditInput = {
						quote: requiredString(args, "quote", ERROR_PREFIX),
						file: entryFileOf(args.file, ERROR_PREFIX),
						heading: requiredString(args, "heading", ERROR_PREFIX),
						entry: requiredString(args, "entry", ERROR_PREFIX),
					};
					return textResult(await service.edit(context, input));
				}
				case TOOL_NAMES.forget: {
					assertWritesAllowed();
					const context = await trustedContext(
						pluginDataDir,
						args[CONTEXT_ARGUMENT],
					);
					const input: ForgetInput = {
						quote: requiredString(args, "quote", ERROR_PREFIX),
						file:
							args.file !== undefined
								? entryFileOf(args.file, ERROR_PREFIX)
								: undefined,
						heading: optionalString(args, "heading", ERROR_PREFIX),
						note: optionalString(args, "note", ERROR_PREFIX),
					};
					return textResult(await service.forget(context, input));
				}
				case TOOL_NAMES.setup: {
					assertWritesAllowed();
					const context = await trustedContext(
						pluginDataDir,
						args[CONTEXT_ARGUMENT],
					);
					const input: SetupInput = {
						dataDir: requiredString(args, "dataDir", ERROR_PREFIX),
						confirm: optionalString(args, "confirm", ERROR_PREFIX),
					};
					const result = await service.setup(context, input);
					return textResult(result.receipt);
				}
				case TOOL_NAMES.lint: {
					// F3: lint repairs files and rebuilds INDEX.md, so it is a
					// write: it honors HOLOCRON_ALLOW_WRITES=0 and requires a
					// captureValid context like the other writes. The context is
					// a trust gate only; the core lint takes no write context.
					assertWritesAllowed();
					await trustedContext(pluginDataDir, args[CONTEXT_ARGUMENT]);
					// F4: the recording wrapper shares HolocronService's
					// in-memory lint count with post-write maintenance, so an
					// explicit lint followed by a write with an unchanged
					// nonzero problem count emits no repeated notice.
					return textResult(await service.lint());
				}
				default:
					throw new Error(`holocron: unknown tool "${name}".`);
			}
		} catch (error) {
			return {
				content: [{ type: "text", text: errorMessage(error) }],
				isError: true,
			};
		}
	});
	return server;
}

async function main(): Promise<void> {
	const pluginDataDir = process.env.PLUGIN_DATA;
	if (!pluginDataDir) {
		console.error(
			"holocron agy mcp: PLUGIN_DATA is not set. Install holocron as an Antigravity plugin so agy provides PLUGIN_ROOT and PLUGIN_DATA.",
		);
		process.exit(1);
	}
	if (!process.env.PLUGIN_ROOT) {
		try {
			findPluginRoot();
		} catch (error) {
			console.error(`holocron agy mcp: ${errorMessage(error)}`);
			process.exit(1);
		}
	}
	const server = createHolocronServer({ pluginDataDir });
	await server.connect(new StdioServerTransport());
}

if (import.meta.main) {
	await main();
}
