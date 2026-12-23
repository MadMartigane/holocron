/**
 * Per-conversation state of the Antigravity (`agy`) plugin adapter, stored
 * under `PLUGIN_DATA/sessions/<sha256(conversationId)>.json`.
 *
 * `agy` runs every hook as a short-lived process and the MCP server as a
 * long-lived stdio process, so cross-process state lives under `PLUGIN_DATA`.
 * State files are named by the SHA-256 hex digest of `conversationId`, so a
 * hostile id cannot escape the sessions directory, and every write goes
 * through the core atomic writer with `0o700` dir / `0o600` file modes.
 */
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { RECENT_INPUTS } from "../../core/provenance.ts";
import { readOptionalFile, writeFileAtomic } from "../../core/storage.ts";
import { sessionsDirFor } from "./constants.ts";

const sessionQueues = new Map<string, Promise<unknown>>();

function withSessionLock<T>(key: string, job: () => Promise<T>): Promise<T> {
	const previous = sessionQueues.get(key) ?? Promise.resolve();
	const run = previous.then(job, job);
	const settled = run.then(
		() => undefined,
		() => undefined,
	);
	sessionQueues.set(key, settled);
	void settled.finally(() => {
		if (sessionQueues.get(key) === settled) sessionQueues.delete(key);
	});
	return run;
}

/**
 * Persisted state of one Antigravity conversation.
 *
 * Legacy state files written by an older adapter version may still carry a
 * `reportedLintCount` field (the removed persisted lint-dedup counter, F4):
 * reads ignore that unknown field, so those files stay loadable, and the
 * next write drops it.
 */
export interface AgySessionState {
	readonly sessionId: string;
	readonly inputs: readonly string[];
	readonly armed: boolean;
	readonly captureValid: boolean;
}

/** Fresh armed state for a conversation with no captured prompt yet. */
export function emptySessionState(sessionId: string): AgySessionState {
	return {
		sessionId,
		inputs: [],
		armed: true,
		captureValid: false,
	};
}

/** SHA-256 hex file name so any `conversationId` stays inside `sessions/`. */
export function stateFileName(sessionId: string): string {
	return `${createHash("sha256").update(sessionId).digest("hex")}.json`;
}

/** Absolute path of one conversation's state file. */
export function statePathFor(pluginDataDir: string, sessionId: string): string {
	return join(sessionsDirFor(pluginDataDir), stateFileName(sessionId));
}

function parseState(
	value: unknown,
	sessionId: string,
): AgySessionState | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	if (record.sessionId !== sessionId) return undefined;
	if (!Array.isArray(record.inputs)) return undefined;
	const inputs: string[] = [];
	for (const input of record.inputs) {
		if (typeof input !== "string") return undefined;
		inputs.push(input);
	}
	if (inputs.length > RECENT_INPUTS) return undefined;
	if (typeof record.armed !== "boolean") return undefined;
	if (typeof record.captureValid !== "boolean") return undefined;
	// Unknown fields (a legacy `reportedLintCount`, F4) are ignored: the
	// record is rebuilt from the known fields only.
	return {
		sessionId,
		inputs,
		armed: record.armed,
		captureValid: record.captureValid,
	};
}

/** Loads one conversation's state, or `undefined` when missing or malformed. */
export async function loadSessionState(
	pluginDataDir: string,
	sessionId: string,
): Promise<AgySessionState | undefined> {
	if (typeof sessionId !== "string" || sessionId === "") return undefined;
	let raw: string | undefined;
	try {
		raw = await readOptionalFile(statePathFor(pluginDataDir, sessionId));
	} catch {
		return undefined;
	}
	if (raw === undefined) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	return parseState(parsed, sessionId);
}

async function writeNormalizedState(
	pluginDataDir: string,
	state: AgySessionState,
): Promise<void> {
	const normalized: AgySessionState = {
		sessionId: state.sessionId,
		inputs: state.inputs.slice(-RECENT_INPUTS),
		armed: state.armed,
		captureValid: state.captureValid,
	};
	await mkdir(sessionsDirFor(pluginDataDir), { recursive: true, mode: 0o700 });
	await writeFileAtomic(
		statePathFor(pluginDataDir, state.sessionId),
		`${JSON.stringify(normalized, null, 2)}\n`,
		{ mode: 0o600 },
	);
}

/** Atomically saves one conversation's state under `PLUGIN_DATA/sessions/`. */
export async function saveSessionState(
	pluginDataDir: string,
	state: AgySessionState,
): Promise<void> {
	if (typeof state.sessionId !== "string" || state.sessionId === "") {
		throw new Error(
			"holocron agy state: a session state needs a non-empty conversationId.",
		);
	}
	const key = statePathFor(pluginDataDir, state.sessionId);
	await withSessionLock(key, () => writeNormalizedState(pluginDataDir, state));
}

/** Serialized read-modify-write update of an existing state. */
export async function updateSessionState<T = AgySessionState>(
	pluginDataDir: string,
	sessionId: string,
	updater: (latest: AgySessionState) => {
		readonly state: AgySessionState;
		readonly result: T;
	},
): Promise<T | undefined> {
	if (typeof sessionId !== "string" || sessionId === "") return undefined;
	const key = statePathFor(pluginDataDir, sessionId);
	return withSessionLock(key, async () => {
		const latest = await loadSessionState(pluginDataDir, sessionId);
		if (latest === undefined) return undefined;
		const { state, result } = updater(latest);
		await writeNormalizedState(pluginDataDir, state);
		return result;
	});
}

/** Appends one raw user prompt, keeping only the last `RECENT_INPUTS`. */
export function appendInput(
	state: AgySessionState,
	prompt: string,
): AgySessionState {
	return {
		...state,
		inputs: [...state.inputs, prompt].slice(-RECENT_INPUTS),
	};
}
