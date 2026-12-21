/**
 * MCP server of the holocron Vibe plugin: five thin stdio tools over the T4
 * core service — save, edit, forget, setup and lint.
 *
 * Vibe launches this server from mcp.json (`bun ${PLUGIN_ROOT}/src/adapters/
 * vibe/mcp.ts`) with PLUGIN_ROOT and PLUGIN_DATA in the environment, and
 * qualifies the registered tool names as `plugin_<namespace>_<source>.<tool>`
 * (src/adapters/vibe/constants.ts). The server itself registers the leaf names.
 *
 * Every tool carries the reserved `__holocron_context` argument. The strict
 * pre-tool hook overwrites it with the trusted session kind, session id and
 * stored raw inputs; this server independently refuses any context that is
 * missing, malformed, does not match the session state stored under
 * PLUGIN_DATA, or whose last user capture did not finalize
 * (`captureValid:false`, D1), so a model-filled or stale context is never
 * trusted. The core still performs the final provenance decision (main
 * session, quote found verbatim in the last raw user inputs, whole-token setup
 * path).
 *
 * All memory semantics live in src/core/; this file only maps MCP calls to the
 * core service. There is no external memory service and no official memory MCP
 * server: the local transport only exposes the holocron core.
 *
 * Maintenance ownership (D2): this server is constructed with
 * `autoMaintenance: false`, so MCP save/edit/forget only write and the
 * successful `post_tool` hook is the sole write-maintenance caller for them.
 * Explicit lint runs one maintenance (`lintWithCount`) and routes its count
 * through the same persisted dedup decision as the post-tool hook. A failed,
 * timed-out or undelivered post_tool therefore means no maintenance for that
 * write — there is no MCP fallback (residual risk, documented in
 * docs/validation.md).
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { assertMainSession, type WriteContext } from "../../core/provenance.ts";
import {
	HolocronService,
	type EditInput,
	type ForgetInput,
	type SaveInput,
} from "../../core/service.ts";
import type { EntryFile, MemoryFile } from "../../core/types.ts";
import {
	configPathFor,
	CONTEXT_ARGUMENT,
	LINT_COMMAND,
	PLUGIN_NAME,
	SKILL_NAMES,
	TOOL_NAMES,
	VIBE_OPERATIONS,
} from "./constants.ts";
import {
	loadSessionState,
	recordPersistedMaintenanceDecision,
} from "./state.ts";

/** The version reported in the MCP initialize handshake. */
const SERVER_VERSION = "0.1.0";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function requiredString(
	params: Record<string, unknown>,
	field: string,
): string {
	const value = params[field];
	if (typeof value !== "string") {
		throw new Error(`holocron: ${field} must be a string.`);
	}
	return value;
}

function optionalString(
	params: Record<string, unknown>,
	field: string,
): string | undefined {
	const value = params[field];
	if (value === undefined) return undefined;
	if (typeof value !== "string") {
		throw new Error(`holocron: ${field} must be a string.`);
	}
	return value;
}

function memoryFileOf(value: unknown): MemoryFile {
	if (value === "KNOWLEDGE" || value === "TODO" || value === "GLOSSARY") {
		return value;
	}
	throw new Error("holocron: file must be KNOWLEDGE, TODO or GLOSSARY.");
}

function entryFileOf(value: unknown): EntryFile {
	if (value === "KNOWLEDGE" || value === "TODO") return value;
	throw new Error("holocron: file must be KNOWLEDGE or TODO.");
}

/**
 * The JSON schema of the reserved context argument, as listed to the model. It
 * is optional in the schema (the hook supplies it) but the handlers require it
 * to match the stored session state exactly.
 */
const CONTEXT_SCHEMA = {
	type: "object",
	description:
		"Trusted write context. Overwritten by the holocron pre-tool hook from the stored session state — do not fill it yourself; a call whose context does not match the stored state is refused.",
	properties: {
		kind: { type: "string", enum: ["main", "subagent"] },
		sessionId: { type: "string" },
		inputs: { type: "array", items: { type: "string" } },
	},
	required: ["kind", "sessionId", "inputs"],
} as const;

/** One tool of the holocron group, as listed by tools/list. */
interface ToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Record<string, unknown>;
}

const TOOL_DEFINITIONS: readonly ToolDefinition[] = [
	{
		name: TOOL_NAMES.save,
		description: `Add one entry to the holocron memory (KNOWLEDGE, TODO or GLOSSARY). Only when the user's own message asks to save it. Read the holocron skill (${SKILL_NAMES.holocron}) before the first call of a session.`,
		inputSchema: {
			type: "object",
			properties: {
				quote: {
					type: "string",
					description:
						"Verbatim excerpt of the user's message that asks for the write, request words included.",
				},
				file: {
					type: "string",
					enum: ["KNOWLEDGE", "TODO", "GLOSSARY"],
					description: "The memory file to write.",
				},
				entry: {
					type: "string",
					description: "Markdown to add, in the format of the holocron skill.",
				},
				section: {
					type: "string",
					description: "Exact heading line to add under (TODO and GLOSSARY).",
				},
				[CONTEXT_ARGUMENT]: CONTEXT_SCHEMA,
			},
			required: ["quote", "file"],
		},
	},
	{
		name: TOOL_NAMES.edit,
		description: `Rewrite one KNOWLEDGE or TODO entry, found by its exact heading line. Only when the user's own message asks to change it. Read the holocron skill (${SKILL_NAMES.holocron}) before the first call of a session.`,
		inputSchema: {
			type: "object",
			properties: {
				quote: {
					type: "string",
					description:
						"Verbatim excerpt of the user's message that asks for the change, request words included.",
				},
				file: {
					type: "string",
					enum: ["KNOWLEDGE", "TODO"],
					description: "The memory file of the entry.",
				},
				heading: {
					type: "string",
					description:
						'Exact heading line of the entry, for example "### Topic".',
				},
				entry: {
					type: "string",
					description:
						"The whole new entry, in the format of the holocron skill.",
				},
				[CONTEXT_ARGUMENT]: CONTEXT_SCHEMA,
			},
			required: ["quote", "file", "heading", "entry"],
		},
	},
	{
		name: TOOL_NAMES.forget,
		description:
			"Delete one KNOWLEDGE or TODO entry by its exact heading line, or one document note by its path in the memory directory. Only when the user's own message asks to forget it.",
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
					description: "The memory file of the entry (with heading).",
				},
				heading: {
					type: "string",
					description: "Exact heading line of the entry to delete (with file).",
				},
				note: {
					type: "string",
					description:
						"Path of a document note, relative to the memory directory (instead of file and heading).",
				},
				[CONTEXT_ARGUMENT]: CONTEXT_SCHEMA,
			},
			required: ["quote"],
		},
	},
	{
		name: TOOL_NAMES.setup,
		description:
			"Store the holocron memory directory the user just typed. Only when holocron asked for it and the user answered with a path.",
		inputSchema: {
			type: "object",
			properties: {
				dataDir: {
					type: "string",
					description: "The path exactly as the user typed it.",
				},
				[CONTEXT_ARGUMENT]: CONTEXT_SCHEMA,
			},
			required: ["dataDir"],
		},
	},
	{
		name: TOOL_NAMES.lint,
		description: `Repair the holocron memory where one correction is certain, rebuild INDEX.md, and list every other problem for a decision. Also invocable by the user as ${LINT_COMMAND}.`,
		inputSchema: {
			type: "object",
			properties: {
				[CONTEXT_ARGUMENT]: CONTEXT_SCHEMA,
			},
		},
	},
];

/**
 * Validates the hook-supplied context against the session state stored under
 * the plugin data directory, and fails closed: a missing, malformed,
 * mismatching or not-capture-valid context is an operation error, so the call
 * never reaches the core with an untrusted context.
 */
async function trustedContext(
	pluginDataDir: string,
	raw: unknown,
): Promise<WriteContext> {
	const record = asRecord(raw);
	if (record === undefined) {
		throw new Error(
			`holocron: refused — the ${CONTEXT_ARGUMENT} argument is required; the pre-tool hook must supply it from the stored session state.`,
		);
	}
	const { kind, sessionId, inputs } = record;
	if (kind !== "main" && kind !== "subagent") {
		throw new Error(
			`holocron: refused — context.kind must be "main" or "subagent".`,
		);
	}
	if (typeof sessionId !== "string" || sessionId === "") {
		throw new Error(
			"holocron: refused — context.sessionId must be a non-empty string.",
		);
	}
	if (!Array.isArray(inputs)) {
		throw new Error(
			"holocron: refused — context.inputs must be an array of strings.",
		);
	}
	const strings: string[] = [];
	for (const input of inputs) {
		if (typeof input !== "string") {
			throw new Error(
				"holocron: refused — context.inputs must be an array of strings.",
			);
		}
		strings.push(input);
	}
	const state = await loadSessionState(pluginDataDir, sessionId);
	if (state === undefined) {
		throw new Error(
			`holocron: refused — no trusted session state is stored for session ${sessionId}; the pre-tool hook must supply the context.`,
		);
	}
	if (!state.captureValid) {
		// D1: the last attempted genuine-user capture of this session did not
		// finalize; the stored inputs — including any old quote — are not
		// trusted until a genuine user capture succeeds. This server never
		// marks state valid.
		throw new Error(
			"holocron: refused — the last user prompt capture of this session did not complete, so the stored context is not trusted; recapture a genuine user prompt.",
		);
	}
	const matches =
		state.inputs.length === strings.length &&
		state.inputs.every((input, index) => input === strings[index]);
	if (!matches) {
		throw new Error(
			"holocron: refused — the supplied context does not match the stored session state; only the pre-tool hook may supply it.",
		);
	}
	return { kind, sessionId, inputs: strings };
}

function textResult(text: string): Record<string, unknown> {
	return { content: [{ type: "text", text }] };
}

/** The five tool handlers, keyed by leaf tool name. */
function makeHandlers(service: HolocronService, pluginDataDir: string) {
	return {
		async save(args: unknown): Promise<Record<string, unknown>> {
			const params = asRecord(args) ?? {};
			const context = await trustedContext(
				pluginDataDir,
				params[CONTEXT_ARGUMENT],
			);
			await service.start(context, false);
			const input: SaveInput = {
				quote: requiredString(params, "quote"),
				file: memoryFileOf(params.file),
				entry: optionalString(params, "entry"),
				section: optionalString(params, "section"),
			};
			return textResult(await service.save(context, input));
		},
		async edit(args: unknown): Promise<Record<string, unknown>> {
			const params = asRecord(args) ?? {};
			const context = await trustedContext(
				pluginDataDir,
				params[CONTEXT_ARGUMENT],
			);
			await service.start(context, false);
			const input: EditInput = {
				quote: requiredString(params, "quote"),
				file: entryFileOf(params.file),
				heading: requiredString(params, "heading"),
				entry: requiredString(params, "entry"),
			};
			return textResult(await service.edit(context, input));
		},
		async forget(args: unknown): Promise<Record<string, unknown>> {
			const params = asRecord(args) ?? {};
			const context = await trustedContext(
				pluginDataDir,
				params[CONTEXT_ARGUMENT],
			);
			await service.start(context, false);
			const input: ForgetInput = {
				quote: requiredString(params, "quote"),
				file: params.file === undefined ? undefined : entryFileOf(params.file),
				heading: optionalString(params, "heading"),
				note: optionalString(params, "note"),
			};
			return textResult(await service.forget(context, input));
		},
		async setup(args: unknown): Promise<Record<string, unknown>> {
			const params = asRecord(args) ?? {};
			const context = await trustedContext(
				pluginDataDir,
				params[CONTEXT_ARGUMENT],
			);
			await service.start(context, false);
			const result = await service.setup(
				context,
				requiredString(params, "dataDir"),
			);
			return textResult(result.receipt);
		},
		async lint(args: unknown): Promise<Record<string, unknown>> {
			const params = asRecord(args) ?? {};
			// The lint tool carries the context as a trust gate like the write
			// tools; the core lint operation itself takes no write context.
			const context = await trustedContext(
				pluginDataDir,
				params[CONTEXT_ARGUMENT],
			);
			assertMainSession(context);
			// One explicit maintenance run; the full report is the lint result.
			const { report, problemCount } = await service.lintWithCount();
			// The count goes through the one shared persisted dedup decision
			// (reloaded latest state first) that the post-tool hook also uses;
			// no notice is appended merely because the decision is true.
			await recordPersistedMaintenanceDecision(
				pluginDataDir,
				context.sessionId,
				problemCount,
			);
			return textResult(report);
		},
	};
}

/**
 * Creates the holocron MCP server over one plugin data directory. The server
 * answers initialize, tools/list and tools/call; every tool call is validated
 * and drives the core service.
 */
export function createHolocronServer(options: {
	readonly pluginDataDir: string;
}): Server {
	const { pluginDataDir } = options;
	const service = new HolocronService({
		configPath: configPathFor(pluginDataDir),
		operations: VIBE_OPERATIONS,
		// D2: the Vibe MCP server opts out of automatic post-write maintenance —
		// this is the only construction site that does. MCP save/edit/forget
		// only write; the matched successful `post_tool` hook is the sole Vibe
		// write-maintenance caller for those writes, and explicit lint runs its
		// own single maintenance. Residual risk (documented): a failed,
		// timed-out or undelivered post_tool means no maintenance for that
		// write — there is no MCP fallback.
		autoMaintenance: false,
		// Core messages (post-write lint notices and maintenance failures) are
		// diagnostics: the post-tool hook delivers the reportable notice, so
		// stderr carries them here and stdout stays the protocol stream.
		notify: (message) => {
			process.stderr.write(`[holocron:${message.type}] ${message.content}\n`);
		},
	});
	const handlers = makeHandlers(service, pluginDataDir);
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
		const { name, arguments: args } = request.params;
		try {
			switch (name) {
				case TOOL_NAMES.save:
					return await handlers.save(args);
				case TOOL_NAMES.edit:
					return await handlers.edit(args);
				case TOOL_NAMES.forget:
					return await handlers.forget(args);
				case TOOL_NAMES.setup:
					return await handlers.setup(args);
				case TOOL_NAMES.lint:
					return await handlers.lint(args);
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

/**
 * Finds the plugin root by walking up from a directory until a plugin.json is
 * found. Works from both the src/ and the dist/ layouts of the adapter.
 */
export function findPluginRoot(
	startDir: string = dirname(fileURLToPath(import.meta.url)),
): string {
	let dir = startDir;
	for (;;) {
		if (existsSync(join(dir, "plugin.json"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) {
			throw new Error(`holocron: no plugin.json found above ${startDir}.`);
		}
		dir = parent;
	}
}

async function main(): Promise<void> {
	const pluginDataDir = process.env.PLUGIN_DATA;
	if (!pluginDataDir) {
		console.error(
			"holocron vibe mcp: PLUGIN_DATA is not set. Vibe injects PLUGIN_ROOT and PLUGIN_DATA into plugin MCP servers; launch the server through mcp.json.",
		);
		process.exit(1);
	}
	// PLUGIN_ROOT is read for symmetry with the hooks (the server itself only
	// needs the plugin data directory); resolve it so a missing plugin root is
	// reported early instead of at the first tool call.
	if (!process.env.PLUGIN_ROOT) {
		try {
			findPluginRoot();
		} catch (error) {
			console.error(`holocron vibe mcp: ${errorMessage(error)}`);
			process.exit(1);
		}
	}
	const server = createHolocronServer({ pluginDataDir });
	await server.connect(new StdioServerTransport());
}

if (import.meta.main) {
	await main();
}
