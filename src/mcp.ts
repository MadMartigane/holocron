import { createInterface } from "node:readline";
import {
	EDIT_TOOL,
	FORGET_TOOL,
	LINT_TOOL,
	SAVE_TOOL,
	SETUP_TOOL,
	type CallContext,
	type EditInput,
	type EntryFile,
	type ForgetInput,
	type HolocronOptions,
	type MemoryFile,
	type SaveInput,
} from "./constants.ts";
import { formatLintReport } from "./lint.ts";
import { createHolocronService, type HolocronService } from "./service.ts";
import { nonBlank } from "./text.ts";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const SERVER_INFO = { name: "holocron", version: "0.1.0" } as const;

const MEMORY_FILES: readonly MemoryFile[] = ["KNOWLEDGE", "TODO", "GLOSSARY"];
const ENTRY_FILES: readonly EntryFile[] = ["KNOWLEDGE", "TODO"];

export type JsonRpcId = string | number | null;

export interface JsonRpcErrorObject {
	readonly code: number;
	readonly message: string;
	readonly data?: unknown;
}

export interface JsonRpcResponse {
	readonly jsonrpc: "2.0";
	readonly id: JsonRpcId;
	readonly result?: unknown;
	readonly error?: JsonRpcErrorObject;
}

interface McpToolResult {
	readonly content: readonly { readonly type: "text"; readonly text: string }[];
	readonly isError?: true;
}

interface McpToolDefinition {
	readonly name: string;
	readonly description: string;
	readonly inputSchema: Record<string, unknown>;
}

const TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
	{
		name: SAVE_TOOL,
		description:
			"Add one entry to the holocron memory (KNOWLEDGE, TODO or GLOSSARY). Only when the user's own message asks to save it. Read the holocron skill before the first call of a session.",
		inputSchema: {
			type: "object",
			properties: {
				quote: {
					type: "string",
					description: "Verbatim excerpt of the user's message that asks for the write, request words included.",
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
			},
			required: ["quote", "file", "entry"],
			additionalProperties: false,
		},
	},
	{
		name: EDIT_TOOL,
		description:
			"Rewrite one KNOWLEDGE or TODO entry, found by its exact heading line. Only when the user's own message asks to change it. Read the holocron skill before the first call of a session.",
		inputSchema: {
			type: "object",
			properties: {
				quote: {
					type: "string",
					description: "Verbatim excerpt of the user's message that asks for the change, request words included.",
				},
				file: {
					type: "string",
					enum: ["KNOWLEDGE", "TODO"],
					description: "The memory file of the entry.",
				},
				heading: {
					type: "string",
					description: 'Exact heading line of the entry, for example "### Topic".',
				},
				entry: {
					type: "string",
					description: "The whole new entry, in the format of the holocron skill.",
				},
			},
			required: ["quote", "file", "heading", "entry"],
			additionalProperties: false,
		},
	},
	{
		name: FORGET_TOOL,
		description:
			"Delete one KNOWLEDGE or TODO entry by its exact heading line, or one document note by its path in the memory directory. Only when the user's own message asks to forget it.",
		inputSchema: {
			type: "object",
			properties: {
				quote: {
					type: "string",
					description: "Verbatim excerpt of the user's message that asks for the deletion, request words included.",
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
					description: "Path of a document note, relative to the memory directory (instead of file and heading).",
				},
			},
			required: ["quote"],
			additionalProperties: false,
		},
	},
	{
		name: SETUP_TOOL,
		description:
			"Store the holocron memory directory the user just typed. Only when holocron asked for it and the user answered with a path.",
		inputSchema: {
			type: "object",
			properties: {
				dataDir: {
					type: "string",
					description: "The path exactly as the user typed it.",
				},
			},
			required: ["dataDir"],
			additionalProperties: false,
		},
	},
	{
		name: LINT_TOOL,
		description:
			"Repair the holocron memory where one correction is certain, rebuild INDEX.md, and list every other problem for a decision.",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
	},
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonRpcId(value: unknown): value is string | number | null {
	return typeof value === "string" || (typeof value === "number" && Number.isFinite(value)) || value === null;
}

function errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
	return { jsonrpc: "2.0", id, error: { code, message } };
}

function okResponse(id: JsonRpcId, result: unknown): JsonRpcResponse {
	return { jsonrpc: "2.0", id, result };
}

function textResult(text: string): McpToolResult {
	return { content: [{ type: "text", text }] };
}

function errorResult(text: string): McpToolResult {
	return { content: [{ type: "text", text }], isError: true };
}

function requireString(obj: Record<string, unknown>, key: string): string {
	const value = obj[key];
	if (typeof value !== "string") {
		throw new Error(`holocron: invalid argument "${key}", expected a string.`);
	}
	return value;
}

function optionalString(obj: Record<string, unknown>, key: string): string | undefined {
	const value = obj[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string") {
		throw new Error(`holocron: invalid argument "${key}", expected a string.`);
	}
	return value;
}

function requireEnum<T extends string>(obj: Record<string, unknown>, key: string, allowed: readonly T[]): T {
	const value = obj[key];
	if (typeof value !== "string" || !allowed.includes(value as T)) {
		throw new Error(`holocron: invalid argument "${key}", expected one of: ${allowed.join(", ")}.`);
	}
	return value as T;
}

function optionalEnum<T extends string>(
	obj: Record<string, unknown>,
	key: string,
	allowed: readonly T[],
): T | undefined {
	const value = obj[key];
	if (value === undefined) return undefined;
	if (typeof value !== "string" || !allowed.includes(value as T)) {
		throw new Error(`holocron: invalid argument "${key}", expected one of: ${allowed.join(", ")}.`);
	}
	return value as T;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[]): void {
	const allowedSet = new Set(allowed);
	for (const key of Object.keys(obj)) {
		if (!allowedSet.has(key)) {
			throw new Error(`holocron: unexpected argument "${key}".`);
		}
	}
}

function parseSaveInput(args: Record<string, unknown>): SaveInput {
	assertAllowedKeys(args, ["quote", "file", "entry", "section"]);
	return {
		quote: requireString(args, "quote"),
		file: requireEnum(args, "file", MEMORY_FILES),
		entry: requireString(args, "entry"),
		section: optionalString(args, "section"),
	};
}

function parseEditInput(args: Record<string, unknown>): EditInput {
	assertAllowedKeys(args, ["quote", "file", "heading", "entry"]);
	return {
		quote: requireString(args, "quote"),
		file: requireEnum(args, "file", ENTRY_FILES),
		heading: requireString(args, "heading"),
		entry: requireString(args, "entry"),
	};
}

function parseForgetInput(args: Record<string, unknown>): ForgetInput {
	assertAllowedKeys(args, ["quote", "file", "heading", "note"]);
	return {
		quote: requireString(args, "quote"),
		file: optionalEnum(args, "file", ENTRY_FILES),
		heading: optionalString(args, "heading"),
		note: optionalString(args, "note"),
	};
}

function resolveCallContext(): CallContext {
	const conversationId = nonBlank(process.env.HOLOCRON_SESSION_ID);
	return conversationId !== undefined ? { conversationId } : {};
}

async function callTool(
	name: string,
	rawArgs: unknown,
	service: HolocronService,
): Promise<McpToolResult> {
	if (rawArgs !== undefined && !isRecord(rawArgs)) {
		return errorResult("holocron: tool arguments must be a JSON object.");
	}
	const args = rawArgs ?? {};
	const ctx = resolveCallContext();
	try {
		switch (name) {
			case SAVE_TOOL:
				return textResult(await service.save(parseSaveInput(args), ctx));
			case EDIT_TOOL:
				return textResult(await service.edit(parseEditInput(args), ctx));
			case FORGET_TOOL:
				return textResult(await service.forget(parseForgetInput(args), ctx));
			case SETUP_TOOL: {
				assertAllowedKeys(args, ["dataDir"]);
				return textResult(await service.setup(requireString(args, "dataDir"), ctx));
			}
			case LINT_TOOL: {
				assertAllowedKeys(args, []);
				return textResult(formatLintReport(await service.lint(ctx)));
			}
			default:
				return errorResult(`holocron: unknown tool "${name}".`);
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return errorResult(message);
	}
}

function negotiateProtocolVersion(params: unknown): string {
	if (isRecord(params) && typeof params.protocolVersion === "string") {
		if ((SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(params.protocolVersion)) {
			return params.protocolVersion;
		}
	}
	return DEFAULT_PROTOCOL_VERSION;
}

export async function handleJsonRpcMessage(
	message: unknown,
	service: HolocronService,
): Promise<JsonRpcResponse | undefined> {
	if (!isRecord(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
		const id = isRecord(message) && isJsonRpcId(message.id) ? message.id : null;
		return errorResponse(id, -32600, "Invalid Request");
	}

	const hasId = "id" in message;
	const id = hasId && isJsonRpcId(message.id) ? message.id : null;
	if (!hasId) {
		// Notifications (including notifications/initialized) never receive a reply.
		return undefined;
	}

	switch (message.method) {
		case "initialize":
			return okResponse(id, {
				protocolVersion: negotiateProtocolVersion(message.params),
				capabilities: { tools: {} },
				serverInfo: SERVER_INFO,
			});
		case "ping":
			return okResponse(id, {});
		case "tools/list":
			return okResponse(id, { tools: TOOL_DEFINITIONS });
		case "tools/call": {
			if (!isRecord(message.params) || typeof message.params.name !== "string") {
				return errorResponse(id, -32602, "Invalid params: expected tool name.");
			}
			const result = await callTool(message.params.name, message.params.arguments, service);
			return okResponse(id, result);
		}
		default:
			return errorResponse(id, -32601, `Method not found: ${message.method}`);
	}
}

export interface McpServer {
	readonly service: HolocronService;
	handleMessage(message: unknown): Promise<JsonRpcResponse | undefined>;
	handleLine(line: string): Promise<JsonRpcResponse | undefined>;
}

export function createMcpServer(options: HolocronOptions = {}): McpServer {
	const service = createHolocronService(options);

	async function handleMessage(message: unknown): Promise<JsonRpcResponse | undefined> {
		return handleJsonRpcMessage(message, service);
	}

	async function handleLine(line: string): Promise<JsonRpcResponse | undefined> {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return errorResponse(null, -32700, "Parse error");
		}
		return handleJsonRpcMessage(parsed, service);
	}

	return { service, handleMessage, handleLine };
}

function writeResponse(response: JsonRpcResponse): void {
	process.stdout.write(`${JSON.stringify(response)}\n`);
}

export async function runMcpStdio(options: HolocronOptions = {}): Promise<void> {
	const server = createMcpServer(options);
	const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

	let chain: Promise<void> = Promise.resolve();
	const onLine = (line: string): void => {
		const trimmed = line.trim();
		if (!trimmed) return;
		chain = chain.then(async () => {
			try {
				const response = await server.handleLine(trimmed);
				if (response !== undefined) writeResponse(response);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				console.error(`holocron mcp: internal error: ${detail}`);
			}
		});
	};

	rl.on("line", onLine);
	await new Promise<void>(resolve => {
		rl.once("close", resolve);
	});
	await chain;
}

function parseMcpArgs(argv: readonly string[]): HolocronOptions {
	let configPath: string | undefined;
	let dataDir: string | undefined;
	let stateDir: string | undefined;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = (): string => {
			const value = argv[++i];
			if (value === undefined) throw new Error(`holocron mcp: missing value for ${arg}`);
			return value;
		};
		if (arg === "--config") configPath = next();
		else if (arg.startsWith("--config=")) configPath = arg.slice("--config=".length);
		else if (arg === "--data-dir") dataDir = next();
		else if (arg.startsWith("--data-dir=")) dataDir = arg.slice("--data-dir=".length);
		else if (arg === "--state-dir") stateDir = next();
		else if (arg.startsWith("--state-dir=")) stateDir = arg.slice("--state-dir=".length);
		else throw new Error(`holocron mcp: unknown argument "${arg}"`);
	}

	return { configPath, dataDir, stateDir };
}

if (import.meta.main) {
	try {
		await runMcpStdio(parseMcpArgs(process.argv.slice(2)));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(message);
		process.exitCode = 2;
	}
}
