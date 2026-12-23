/**
 * Lifecycle hook adapter of the holocron Antigravity (`agy`) plugin.
 *
 * `agy` spawns each hook command from the plugin root with `PLUGIN_ROOT` and
 * `PLUGIN_DATA` in the environment, passes a camelCase protojson payload on
 * stdin, and parses stdout strictly as the event's protojson result schema:
 *
 * - `SessionStart`: arms the startup selection for `conversationId`, keeping
 *   any previously captured inputs and `captureValid` bit.
 * - `PreInvocation`: fires before every model call; gated on
 *   `invocationNum === 0` (start of a user turn), captures `lastUserInput`
 *   (last three raw prompts per `conversationId`) and injects the shared
 *   rules + core startup output (setup instruction, index or notice) on the
 *   first prompt via `injectSteps`.
 * - `PreToolUse`: matches the holocron MCP tools, enforces
 *   `HOLOCRON_ALLOW_WRITES=0` opt-out, verifies a well-formed `captureValid`
 *   state exists for `conversationId`, and overwrites `__holocron_context`
 *   with the trusted context (`kind: "main"`, `sessionId`, `inputs`).
 *
 * All memory semantics live in `src/core/`.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { asRecord } from "../../core/input.ts";
import { frontmatterEnd } from "../../core/markdown.ts";
import type { WriteContext } from "../../core/provenance.ts";
import { HolocronSession, type ServiceMessage } from "../../core/session.ts";
import { errorMessage, splitLines } from "../../core/text.ts";
import {
	AGY_OPERATIONS,
	AGY_SERVER_NAMES,
	CONTEXT_ARGUMENT,
	DIRECT_TOOL_NAMES,
	SHARED_RULES_PATH,
	WRITE_TOOL_NAMES,
	configPathFor,
	findPluginRoot,
} from "./constants.ts";
import {
	appendInput,
	emptySessionState,
	loadSessionState,
	saveSessionState,
	updateSessionState,
} from "./state.ts";

/** An Antigravity hook payload read from stdin. */
export type AgyHookPayload = Record<string, unknown>;

/** Hook result returned to the CLI entry point. */
export interface HookResult {
	readonly output: Record<string, unknown>;
	readonly afterOutput?: (() => Promise<void>) | undefined;
}

/** Directories required by a hook run. */
export interface HookEnv {
	readonly pluginRoot: string;
	readonly pluginDataDir: string;
}

function requireConversationId(payload: AgyHookPayload): string {
	const id = payload.conversationId;
	if (typeof id !== "string" || id === "") {
		throw new Error(
			"holocron agy hook: payload conversationId must be a non-empty string.",
		);
	}
	return id;
}

function matchedToolName(rawName: unknown): string | undefined {
	if (typeof rawName !== "string") return undefined;
	return DIRECT_TOOL_NAMES.get(rawName);
}

function isHolocronServer(rawServer: unknown): boolean {
	return typeof rawServer === "string" && AGY_SERVER_NAMES.has(rawServer);
}

interface MatchedCall {
	readonly toolName: string;
	readonly isLazyWrapper: boolean;
	readonly existingArgs: Record<string, unknown>;
}

function matchHolocronCall(
	toolCall: Record<string, unknown> | undefined,
): MatchedCall | undefined {
	if (toolCall === undefined) return undefined;
	const rawName = toolCall.name;
	if (rawName === "call_mcp_tool") {
		const wrapperArgs = asRecord(toolCall.args);
		if (!isHolocronServer(wrapperArgs?.ServerName)) return undefined;
		const wrappedTool = matchedToolName(wrapperArgs?.ToolName);
		if (wrappedTool === undefined) return undefined;
		const innerArgs = asRecord(wrapperArgs?.Arguments) ?? {};
		return {
			toolName: wrappedTool,
			isLazyWrapper: true,
			existingArgs: innerArgs,
		};
	}
	const direct = matchedToolName(rawName);
	if (direct === undefined) return undefined;
	return { toolName: direct, isLazyWrapper: false, existingArgs: {} };
}

function deny(reason: string): Record<string, unknown> {
	return { decision: "deny", reason };
}

function preInvocationOutput(systemMessage?: string): Record<string, unknown> {
	if (systemMessage === undefined || systemMessage === "") {
		return { injectSteps: [], terminationBehavior: "" };
	}
	return {
		injectSteps: [{ systemMessage: { systemMessage } }],
		terminationBehavior: "",
	};
}

async function readSharedRules(pluginRoot: string): Promise<string> {
	try {
		const raw = await readFile(join(pluginRoot, SHARED_RULES_PATH), "utf8");
		const lines = splitLines(raw);
		const end = frontmatterEnd(lines);
		const body = end >= 0 ? lines.slice(end + 1).join("\n") : raw;
		return body.trim();
	} catch {
		return "";
	}
}

async function invalidateCaptureValidity(
	env: HookEnv,
	sessionId: string,
): Promise<void> {
	try {
		await updateSessionState(env.pluginDataDir, sessionId, (latest) => ({
			state: { ...latest, captureValid: false },
			result: undefined,
		}));
	} catch {
		// Best-effort invalidation; caller still reports failure.
	}
}

/** Handles `SessionStart`: arms startup selection for the conversation. */
export async function handleSessionStart(
	payload: AgyHookPayload,
	env: HookEnv,
): Promise<HookResult> {
	const sessionId = requireConversationId(payload);
	const existing = await loadSessionState(env.pluginDataDir, sessionId);
	const base = existing ?? emptySessionState(sessionId);
	await saveSessionState(env.pluginDataDir, { ...base, armed: true });
	return { output: {} };
}

/**
 * Handles `PreInvocation`: captures `lastUserInput` at the start of each turn
 * (`invocationNum === 0`) and injects the shared rules + core startup message
 * when the session is armed.
 */
export async function handlePreInvocation(
	payload: AgyHookPayload,
	env: HookEnv,
): Promise<HookResult> {
	const invocationNum = payload.invocationNum;
	if (typeof invocationNum === "number" && invocationNum !== 0) {
		return { output: preInvocationOutput() };
	}
	const sessionId = requireConversationId(payload);
	try {
		const rawInput =
			typeof payload.lastUserInput === "string"
				? payload.lastUserInput.trim()
				: "";
		const state = await loadSessionState(env.pluginDataDir, sessionId);
		const armed = state?.armed ?? true;
		let message: ServiceMessage | undefined;
		if (armed) {
			const session = new HolocronSession({
				configPath: configPathFor(env.pluginDataDir),
				operations: AGY_OPERATIONS,
			});
			await session.start({ kind: "main", sessionId }, false);
			message = await session.startupMessage(rawInput);
		}
		const base = state ?? emptySessionState(sessionId);
		const captured = rawInput === "" ? base : appendInput(base, rawInput);
		const captureValid = rawInput === "" ? base.captureValid : true;
		await saveSessionState(env.pluginDataDir, {
			...captured,
			armed: message !== undefined,
			captureValid,
		});
		if (message === undefined) {
			return { output: preInvocationOutput() };
		}
		const rules = await readSharedRules(env.pluginRoot);
		const text =
			rules === "" ? message.content : `${rules}\n\n${message.content}`;
		return {
			output: preInvocationOutput(text),
			afterOutput: async () => {
				await updateSessionState(env.pluginDataDir, sessionId, (latest) => ({
					state: { ...latest, armed: false },
					result: undefined,
				}));
			},
		};
	} catch (error) {
		await invalidateCaptureValidity(env, sessionId);
		throw error;
	}
}

/**
 * Handles `PreToolUse`: enforces `HOLOCRON_ALLOW_WRITES=0`, verifies a valid
 * stored state exists, and overwrites `__holocron_context` with trusted state.
 */
export async function handlePreToolUse(
	payload: AgyHookPayload,
	env: HookEnv,
): Promise<Record<string, unknown>> {
	const toolCall = asRecord(payload.toolCall);
	const matched = matchHolocronCall(toolCall);
	if (matched === undefined) {
		return { decision: "allow" };
	}
	const { toolName, isLazyWrapper, existingArgs } = matched;
	if (
		WRITE_TOOL_NAMES.has(toolName) &&
		process.env.HOLOCRON_ALLOW_WRITES === "0"
	) {
		return deny(
			"holocron: refused — writes are disabled by HOLOCRON_ALLOW_WRITES=0.",
		);
	}
	const sessionId = requireConversationId(payload);
	const state = await loadSessionState(env.pluginDataDir, sessionId);
	if (state === undefined) {
		return deny(
			"holocron: refused — no trusted session state is available for this conversation.",
		);
	}
	if (WRITE_TOOL_NAMES.has(toolName) && !state.captureValid) {
		return deny(
			"holocron: refused — the last user prompt capture did not complete successfully.",
		);
	}
	const context: WriteContext = {
		kind: "main",
		sessionId: state.sessionId,
		inputs: [...state.inputs],
	};
	if (isLazyWrapper) {
		return {
			decision: "allow",
			overwrite: {
				Arguments: {
					...existingArgs,
					[CONTEXT_ARGUMENT]: context,
				},
			},
		};
	}
	return { decision: "allow", overwrite: { [CONTEXT_ARGUMENT]: context } };
}

function resolveEnv(): HookEnv {
	const pluginDataDir = process.env.PLUGIN_DATA;
	if (!pluginDataDir) {
		throw new Error(
			"PLUGIN_DATA is not set. Install holocron as an Antigravity plugin so agy provides PLUGIN_ROOT and PLUGIN_DATA.",
		);
	}
	const pluginRoot = process.env.PLUGIN_ROOT || findPluginRoot();
	return { pluginRoot, pluginDataDir };
}

async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

function subcommandOf(eventName: unknown): string | undefined {
	switch (eventName) {
		case "SessionStart":
			return "session-start";
		case "PreInvocation":
			return "pre-invocation";
		case "PreToolUse":
			return "pre-tool-use";
		default:
			return undefined;
	}
}

const USAGE =
	"Usage: bun src/adapters/agy/hooks.ts <session-start | pre-invocation | pre-tool-use>";

async function main(argv: readonly string[]): Promise<number> {
	const raw = await readStdin();
	let payload: AgyHookPayload = {};
	if (raw.trim() !== "") {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			process.stderr.write("holocron agy hook: stdin is not valid JSON.\n");
			return 1;
		}
		const record = asRecord(parsed);
		if (record === undefined) {
			process.stderr.write(
				"holocron agy hook: stdin JSON must be an object.\n",
			);
			return 1;
		}
		payload = record;
	}
	const subcommand = argv[0] ?? subcommandOf(payload.hookEventName);
	if (subcommand === undefined) {
		process.stderr.write(`${USAGE}\n`);
		return 2;
	}
	try {
		const env = resolveEnv();
		let result: HookResult;
		switch (subcommand) {
			case "session-start":
				result = await handleSessionStart(payload, env);
				break;
			case "pre-invocation":
				result = await handlePreInvocation(payload, env);
				break;
			case "pre-tool-use":
				result = { output: await handlePreToolUse(payload, env) };
				break;
			default:
				process.stderr.write(`${USAGE}\n`);
				return 2;
		}
		process.stdout.write(`${JSON.stringify(result.output)}\n`);
		if (result.afterOutput !== undefined) await result.afterOutput();
		return 0;
	} catch (error) {
		process.stderr.write(`holocron agy hook failed: ${errorMessage(error)}\n`);
		if (subcommand === "pre-tool-use") {
			process.stdout.write(
				`${JSON.stringify(deny(`holocron: refused — the write guard failed: ${errorMessage(error)}`))}\n`,
			);
			return 0;
		}
		return 1;
	}
}

if (import.meta.main) {
	process.exitCode = await main(process.argv.slice(2));
}
