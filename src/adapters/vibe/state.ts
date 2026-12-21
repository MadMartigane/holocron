/**
 * Per-session state of the Vibe plugin adapter, stored under PLUGIN_DATA.
 *
 * Vibe runs every hook as a separate short-lived process and the MCP server as
 * a long-lived one, so no in-memory state survives between hook invocations:
 * the only cross-process channel is the plugin data directory. This module
 * persists, per session, the last three raw user prompts (the provenance inputs
 * of the core), whether the core startup selection is still owed (the
 * cross-process carrier of the core's arm transitions — the core still decides
 * through `HolocronSession.start`/`startupMessage`/`disarm` what to inject), the
 * id of the newest completed compaction checkpoint entry of the session journal
 * already observed (the T6-F2 rearm marker), whether the last attempted
 * genuine-user capture finalized successfully (`captureValid` — the D1
 * fail-closed validity bit enforced by the pre-tool guard and the MCP server),
 * and the lint problem count reported to the session (notification
 * deduplication).
 *
 * State files are named by a hash of the session id, so a hostile session id
 * cannot escape the sessions directory, and every write goes through the core
 * atomic writer (temporary file plus rename): a failed write never leaves a
 * truncated state file. Nothing is ever written beside the plugin source —
 * all paths are derived from the plugin data directory. The shared
 * `recordPersistedMaintenanceDecision` helper reloads the latest state before
 * recording a lint dedup decision, so the Vibe explicit lint and the post-tool
 * hook share one persisted decision (D2).
 */
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { RECENT_INPUTS } from "../../core/provenance.ts";
import { shouldReportLintCount } from "../../core/session.ts";
import { readOptionalFile, writeFileAtomic } from "../../core/storage.ts";
import { sessionsDirFor } from "./constants.ts";

const sessionQueues = new Map<string, Promise<unknown>>();

/** Serializes in-process writes and read-modify-write updates targeting one session state file. */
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

/** The persisted state of one Vibe session. */
export interface SessionState {
	/** The Vibe session id the state belongs to. */
	readonly sessionId: string;
	/** The last raw interactive user prompts, most recent last (at most `RECENT_INPUTS`). */
	readonly inputs: readonly string[];
	/**
	 * Whether the core startup selection is still owed: armed by a session start
	 * (startup, resume, clear, fork), by a new session id, or by a newer
	 * completed compaction entry observed in the session journal (T6-F2),
	 * disarmed after the first prompt's startup message has been delivered.
	 */
	readonly armed: boolean;
	/**
	 * The id of the newest completed compaction checkpoint entry of the session
	 * journal already observed (`checkpoint-compaction-*`, T6-F2), or null when
	 * none was observed yet. A newer completed entry re-arms `armed` at the next
	 * main-user `pre_agent`. Required: a state record without it is malformed
	 * and fails closed (a state written by an older adapter version is
	 * re-created by the next `pre_agent`).
	 */
	readonly lastCompactionEntryId: string | null;
	/**
	 * Whether the last attempted genuine-user capture of this session finalized
	 * successfully (D1). Set `true` only by the successful finalization write of
	 * a genuine non-empty user capture (the capture write itself when no
	 * post-output finalizer is owed, otherwise the post-output finalizer);
	 * set `false` only on the error path of an attempted user capture or its
	 * finalization (best-effort invalidating write). Context turns
	 * (`input_kind: "context"`) and session start preserve the prior value —
	 * this bit records the outcome of the last attempted capture, it is **not**
	 * a turn-identity freshness mechanism and no `turn_id` check exists. A
	 * record without it is malformed and fails closed.
	 */
	readonly captureValid: boolean;
	/** The problem count of the last maintenance run reported to this session. */
	readonly reportedLintCount: number;
}

/** A fresh armed state for a session with no captured prompt yet. */
export function emptySessionState(sessionId: string): SessionState {
	return {
		sessionId,
		inputs: [],
		armed: true,
		lastCompactionEntryId: null,
		captureValid: false,
		reportedLintCount: 0,
	};
}

/**
 * The state file name of a session: the SHA-256 hex digest of the session id.
 * A session id containing path separators or traversal cannot escape the
 * sessions directory.
 */
export function stateFileName(sessionId: string): string {
	return `${createHash("sha256").update(sessionId).digest("hex")}.json`;
}

/** The absolute path of one session's state file under the plugin data directory. */
export function statePathFor(pluginDataDir: string, sessionId: string): string {
	return join(sessionsDirFor(pluginDataDir), stateFileName(sessionId));
}

/**
 * Validates a parsed state record for one session. Returns undefined when the
 * record is malformed — a malformed state is treated as missing, so every
 * consumer fails closed.
 */
function parseState(
	value: unknown,
	sessionId: string,
): SessionState | undefined {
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
	// T6-F2: the compaction marker is required and must be a string or null; a
	// missing or ill-typed value makes the whole record malformed (fail closed).
	const compactionEntryId = record.lastCompactionEntryId;
	if (compactionEntryId !== null && typeof compactionEntryId !== "string") {
		return undefined;
	}
	// D1: the capture validity bit is required; a missing or ill-typed value
	// (a state written by an older adapter version) makes the whole record
	// malformed, so every consumer fails closed.
	if (typeof record.captureValid !== "boolean") return undefined;
	const count = record.reportedLintCount;
	if (typeof count !== "number" || !Number.isInteger(count) || count < 0) {
		return undefined;
	}
	return {
		sessionId,
		inputs,
		armed: record.armed,
		lastCompactionEntryId: compactionEntryId,
		captureValid: record.captureValid,
		reportedLintCount: count,
	};
}

/**
 * Loads the state of one session, or undefined when it is missing, unreadable
 * or malformed. Consumers treat undefined as "no trusted state" and fail
 * closed.
 */
export async function loadSessionState(
	pluginDataDir: string,
	sessionId: string,
): Promise<SessionState | undefined> {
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
	state: SessionState,
): Promise<void> {
	const normalized: SessionState = {
		sessionId: state.sessionId,
		inputs: state.inputs.slice(-RECENT_INPUTS),
		armed: state.armed,
		lastCompactionEntryId: state.lastCompactionEntryId,
		captureValid: state.captureValid,
		reportedLintCount: state.reportedLintCount,
	};
	await mkdir(sessionsDirFor(pluginDataDir), { recursive: true, mode: 0o700 });
	await writeFileAtomic(
		statePathFor(pluginDataDir, state.sessionId),
		`${JSON.stringify(normalized, null, 2)}\n`,
		{ mode: 0o600 },
	);
}

/**
 * Atomically replaces the state of one session: serialized per session in this
 * process, the sessions directory is created when needed with mode `0o700`,
 * then the state is written through the core atomic writer with mode `0o600`,
 * so a failed write never leaves a truncated file and no temporary file is left
 * behind.
 */
export async function saveSessionState(
	pluginDataDir: string,
	state: SessionState,
): Promise<void> {
	if (typeof state.sessionId !== "string" || state.sessionId === "") {
		throw new Error(
			"holocron state: a session state needs a non-empty session id.",
		);
	}
	const key = statePathFor(pluginDataDir, state.sessionId);
	await withSessionLock(key, () => writeNormalizedState(pluginDataDir, state));
}

/**
 * Serialized read-modify-write update of an existing session state. Returns
 * `undefined` without writing when the state is missing or malformed.
 */
export async function updateSessionState<T = SessionState>(
	pluginDataDir: string,
	sessionId: string,
	updater: (latest: SessionState) => {
		readonly state: SessionState;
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

/** Appends one raw user prompt to a state, keeping only the last `RECENT_INPUTS`. */
export function appendInput(state: SessionState, prompt: string): SessionState {
	return {
		...state,
		inputs: [...state.inputs, prompt].slice(-RECENT_INPUTS),
	};
}

/**
 * The one shared persisted maintenance dedup decision of the Vibe adapter (D2):
 * inside the per-session lock, reload the LATEST well-formed state of the
 * session (never a pre-maintenance snapshot, so an old snapshot cannot
 * overwrite newer capture fields), evaluate `shouldReportLintCount`, and
 * atomically save the latest state with `reportedLintCount: problemCount` —
 * preserving inputs, `captureValid`, armed and compaction fields. Returns the
 * actual decision, or `undefined` for missing/malformed state. Maintenance
 * state updates never change `captureValid`.
 */
export async function recordPersistedMaintenanceDecision(
	pluginDataDir: string,
	sessionId: string,
	problemCount: number,
): Promise<boolean | undefined> {
	return updateSessionState(pluginDataDir, sessionId, (latest) => ({
		state: { ...latest, reportedLintCount: problemCount },
		result: shouldReportLintCount(latest.reportedLintCount, problemCount),
	}));
}
