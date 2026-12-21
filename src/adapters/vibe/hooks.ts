/**
 * Hook adapter of the holocron Vibe plugin.
 *
 * Vibe runs every hook as a separate process: the command in
 * ai.mistral.vibe/hooks.toml is spawned with the plugin root as working
 * directory and with PLUGIN_ROOT and PLUGIN_DATA in the environment, and the
 * hook payload arrives as one JSON object on stdin. The hook answers with one
 * JSON object on stdout that Vibe interprets per hook point
 * (vibe/app_server/_hook_runner.py and mistralai_vibe_local_harness/vibe/
 * _hook_runner.py, verified against local Vibe 3.2.7):
 *
 * - `session_start` (host hook, matched on the source startup/resume/clear/fork):
 *   arms the core startup selection of the session that just opened. The index
 *   depends on the prompt, so nothing is injected here.
 * - `pre_agent` (matched on the `main` agent alias, so only the main session —
 *   a root or a fork — answers; the hook is **strict**, so a failed capture
 *   skips the turn): on a genuine user message (`input_kind` `"user"`), atomically
 *   retains the last three raw prompts and, when the startup selection is armed,
 *   injects the shared rules plus the core startup output (setup instruction,
 *   index or notice) as `additional_context`. A turn started on hook-injected
 *   context (`input_kind` `"context"`) is never captured as a user prompt. The
 *   persisted `captureValid` bit records the outcome of the last attempted
 *   genuine-user capture: it becomes `true` only when such a capture finalizes
 *   successfully and `false` only on the error path of an attempted capture or
 *   its finalization (best-effort invalidating write, then a non-zero exit) —
 *   context turns and session start preserve the prior value. It is not a
 *   turn-identity freshness mechanism; no `turn_id` check exists. Vibe has no
 *   `agent_start` hook; the reference ordering
 *   before_agent_start (inject) → agent_start (disarm) → model call is mapped by
 *   persisting the disarm after the hook output is delivered, before the model
 *   call of the same turn (see `handlePreAgent`). Vibe 3.2.7 exposes no
 *   compaction hook, payload field or session-id change (T6-F2): instead, a
 *   main-user `pre_agent` observes the durable session journal under the
 *   payload's `transcript_path` and re-arms when a newer completed
 *   `checkpoint-compaction-*` entry appears there.
 * - `pre_tool` (strict, matched on the holocron tool group): denies subagent,
 *   stateless and invalidly-captured calls — a write tool called without
 *   trusted session state, or with a state whose last user capture did not
 *   finalize (`captureValid:false`), is refused — and overwrites the reserved
 *   context argument with the trusted session kind, session id and stored raw
 *   inputs. A missing, malformed or stale state fails closed: the hook answers
 *   with an explicit denial, and any unexpected error exits non-zero, which the
 *   strict hook turns into a denial.
 * - `post_tool` (matched on save/edit/forget only): after a successful write,
 *   runs core maintenance once — the SOLE Vibe write-maintenance caller for
 *   save/edit/forget, since the MCP server opts out of automatic scheduling
 *   (D2) — and appends only a new reportable lint notice to the tool result,
 *   deduplicated through the one persisted decision shared with explicit
 *   lint. Setup and lint never trigger a second maintenance run. A failed,
 *   timed-out or undelivered post_tool means no maintenance for that write
 *   (no MCP fallback; documented residual risk).
 *
 * Every memory semantic — formats, entries, scopes, lint, provenance,
 * receipts — lives in src/core/; this adapter only maps harness events to the
 * core API and persists the cross-process session state under PLUGIN_DATA.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { dataDirStatus, loadConfig } from "../../core/config.ts";
import { asRecord } from "../../core/input.ts";
import { maintain } from "../../core/maintenance.ts";
import { frontmatterEnd } from "../../core/markdown.ts";
import type { WriteContext } from "../../core/provenance.ts";
import { lintNoticeContent } from "../../core/service.ts";
import { HolocronSession, type ServiceMessage } from "../../core/session.ts";
import { errorMessage, splitLines } from "../../core/text.ts";
import {
	COMPACTION_CHECKPOINT_PREFIX,
	newestCompletedCompactionEntryId,
} from "./compaction-journal.ts";
import {
	configPathFor,
	CONTEXT_ARGUMENT,
	SHARED_RULES_PATH,
	TOOL_GROUP,
	TOOL_LEAVES,
	TOOL_NAMES,
	VIBE_OPERATIONS,
} from "./constants.ts";
import { findPluginRoot } from "./env.ts";
import {
	appendInput,
	emptySessionState,
	loadSessionState,
	recordPersistedMaintenanceDecision,
	saveSessionState,
} from "./state.ts";

export { COMPACTION_CHECKPOINT_PREFIX, findPluginRoot };

/** A Vibe hook payload: one JSON object on stdin. Fields are read defensively. */
export type VibeHookPayload = Record<string, unknown>;

/** One JSON object on stdout that Vibe interprets for the hook point. */
export type HookOutput = Record<string, unknown>;

/**
 * A hook handler result: the output to print (undefined prints nothing, which
 * Vibe reads as "continue"), plus an optional step to run after the output has
 * been delivered on stdout.
 */
export interface HookResult {
	readonly output: HookOutput | undefined;
	readonly afterOutput?: (() => Promise<void>) | undefined;
}

/** The plugin locations a hook run needs. */
export interface HookEnv {
	readonly pluginRoot: string;
	readonly pluginDataDir: string;
}

/** The session id of a payload, or throws when it is missing or malformed. */
function requireSessionId(payload: VibeHookPayload): string {
	const sessionId = payload.session_id;
	if (typeof sessionId !== "string" || sessionId === "") {
		throw new Error(
			"holocron hook: payload session_id must be a non-empty string.",
		);
	}
	return sessionId;
}

/** The leaf tool name of a payload's qualified tool name (must carry the plugin group prefix). */
function toolLeaf(payload: VibeHookPayload): string {
	const toolName = payload.tool_name;
	if (typeof toolName !== "string") return "";
	const prefix = `${TOOL_GROUP}.`;
	if (!toolName.startsWith(prefix)) return "";
	return toolName.slice(prefix.length);
}

/** The plugin locations of a hook run: PLUGIN_ROOT and PLUGIN_DATA, both injected by Vibe. */
export function resolveEnv(env: NodeJS.ProcessEnv = process.env): HookEnv {
	const pluginDataDir = env.PLUGIN_DATA;
	if (!pluginDataDir) {
		throw new Error(
			"holocron hook: PLUGIN_DATA is not set. Vibe injects PLUGIN_ROOT and PLUGIN_DATA into plugin hooks and MCP servers; run the hooks through ai.mistral.vibe/hooks.toml.",
		);
	}
	return { pluginRoot: env.PLUGIN_ROOT ?? findPluginRoot(), pluginDataDir };
}

/**
 * The shared rules text injected at the first prompt: rules/holocron.md of the
 * plugin root, without its frontmatter, or undefined when it cannot be read
 * (the startup output is still injected without it).
 */
async function readSharedRules(
	pluginRoot: string,
): Promise<string | undefined> {
	try {
		const text = await readFile(join(pluginRoot, SHARED_RULES_PATH), "utf8");
		const lines = splitLines(text);
		const end = frontmatterEnd(lines);
		const body = end >= 0 ? lines.slice(end + 1) : lines;
		const trimmed = body.join("\n").trim();
		return trimmed === "" ? undefined : trimmed;
	} catch {
		return undefined;
	}
}

/**
 * `session_start`: arms the startup selection of the session that just opened
 * (source startup, resume, clear or fork). Captured prompts are kept — like the
 * reference, a session start re-arms without dropping the retained inputs — and
 * the prior `captureValid` value is preserved (a session start never
 * invalidates or restores capture validity; only an attempted user capture
 * changes it). No output: the index depends on the prompt and is injected at
 * `pre_agent`.
 */
export async function handleSessionStart(
	payload: VibeHookPayload,
	env: HookEnv,
): Promise<HookResult> {
	const sessionId = requireSessionId(payload);
	const existing = await loadSessionState(env.pluginDataDir, sessionId);
	const state = existing ?? emptySessionState(sessionId);
	await saveSessionState(env.pluginDataDir, { ...state, armed: true });
	return { output: undefined };
}

/**
 * Best-effort invalidation of the capture validity (D1) after a failed
 * attempted genuine-user capture or its finalization: reload the latest
 * readable state of the known session and save it with `captureValid:false`,
 * preserving every other field. When no readable state exists or the
 * invalidating write itself fails, nothing is persisted — the non-zero hook
 * failure still fails the current turn closed, and the residual limitation is
 * documented rather than claimed away. A malformed stdin payload whose session
 * id cannot be known is never guessed here.
 */
async function invalidateCaptureValidity(
	env: HookEnv,
	sessionId: string,
): Promise<void> {
	try {
		const latest = await loadSessionState(env.pluginDataDir, sessionId);
		if (latest === undefined) return;
		await saveSessionState(env.pluginDataDir, {
			...latest,
			captureValid: false,
		});
	} catch {
		// Best effort only: a failed invalidating write is a residual risk; the
		// caller still fails the turn non-zero.
	}
}

/**
 * `pre_agent`: on a genuine main-user message, atomically retains the last three
 * raw prompts and, when the startup selection is armed, injects the shared rules
 * plus the core startup output (setup instruction, index or notice) — the index
 * only when the core requires it. A turn started on hook-injected context
 * (`input_kind` `"context"`) is never captured as a user prompt and injects
 * nothing; it returns through the early path above with no state write and no
 * `captureValid` change.
 *
 * D1 capture validity: the hook is strict, so an error in an attempted user
 * capture (or in its post-output finalization) exits non-zero and Vibe skips
 * the turn; additionally the prior validity is invalidated best-effort so a
 * failed later capture can never leave an old quote authorized. `captureValid`
 * becomes `true` only in the successful finalization write of a genuine
 * non-empty user capture — the capture write itself when no post-output
 * finalizer is owed, otherwise the finalizer below — and `false` only on the
 * error path of an attempted capture or finalization. It records the outcome of
 * the last attempted capture; it is not a turn-identity freshness mechanism and
 * no `turn_id` check exists. Context turns and session start preserve the prior
 * value.
 *
 * T4-F1 mapping of the harness agent-start event: Vibe has no `agent_start`
 * hook. The reference ordering is before_agent_start (inject the startup
 * message) → agent_start (disarm) → model call. Here the disarm is persisted
 * after the hook output has been delivered on stdout and before the model call
 * of the same turn — the same ordering, with first-prompt-only injection
 * preserved. The arm state itself is never duplicated: the core decides through
 * `HolocronService.start`/`startupMessage`/`disarm`, and the persisted `armed`
 * flag only carries the arm transition across hook processes.
 *
 * T6-F2 compaction rearm: Vibe 3.2.7 exposes no compaction hook, payload field
 * or session-id change, but every hook payload carries `transcript_path`, the
 * session storage root whose durable journal records completed compaction
 * checkpoints. At this `pre_agent` — the only injection point of this
 * architecture — the journal is scanned for the newest completed
 * `checkpoint-compaction-*` entry (automatic and manual triggers alike); when
 * it is newer than the persisted `lastCompactionEntryId` marker, the startup
 * selection is re-armed for this prompt and the marker is persisted, so one
 * compaction re-injects exactly once and then disarms again. Any absent,
 * unreadable or malformed journal fails safe: no rearm, no throw. Detection
 * runs only on `input_kind` `"user"` turns and never touches the `pre_tool`
 * write guard.
 */
export async function handlePreAgent(
	payload: VibeHookPayload,
	env: HookEnv,
): Promise<HookResult> {
	if (payload.input_kind !== "user") return { output: undefined };
	const sessionId = requireSessionId(payload);
	try {
		return await captureUserPrompt(payload, env, sessionId);
	} catch (error) {
		// Error in an attempted genuine-user capture: invalidate the prior
		// validity best-effort, then rethrow so the entry point exits non-zero
		// (the strict prompt-capture hook turns that into a skipped turn). A
		// malformed session id never reaches here, so no id is ever guessed.
		await invalidateCaptureValidity(env, sessionId);
		throw error;
	}
}

/** The attempted genuine-user capture of one `pre_agent` turn (see `handlePreAgent`). */
async function captureUserPrompt(
	payload: VibeHookPayload,
	env: HookEnv,
	sessionId: string,
): Promise<HookResult> {
	const rawPrompt = payload.prompt;
	if (typeof rawPrompt !== "string") {
		throw new Error("holocron hook: payload prompt must be a string.");
	}
	const prompt = rawPrompt.trim();
	const state = await loadSessionState(env.pluginDataDir, sessionId);
	// T6-F2: observe the session journal for a newer completed compaction
	// checkpoint (see newestCompletedCompactionEntryId). A failed detection
	// leaves the persisted marker untouched.
	const compactionEntryId = await newestCompletedCompactionEntryId(
		payload.transcript_path,
	);
	const rearmedByCompaction =
		compactionEntryId !== null &&
		compactionEntryId !== (state?.lastCompactionEntryId ?? null);
	// No state: a new session (a session start source or a session-id change)
	// arms fresh. An existing disarmed state stays disarmed, unless a newer
	// completed compaction entry was just observed in the session journal.
	const armed = rearmedByCompaction || (state?.armed ?? true);
	let message: ServiceMessage | undefined;
	if (armed) {
		const session = new HolocronSession({
			configPath: configPathFor(env.pluginDataDir),
			operations: VIBE_OPERATIONS,
		});
		await session.start({ kind: "main", sessionId }, false);
		message = await session.startupMessage(prompt);
	}
	const base = state ?? emptySessionState(sessionId);
	const captured = prompt === "" ? base : appendInput(base, prompt);
	// Persist the observed marker whenever detection succeeded, so one
	// compaction entry re-arms exactly once; a failed detection leaves the
	// previous marker untouched.
	const marked =
		compactionEntryId !== null
			? { ...captured, lastCompactionEntryId: compactionEntryId }
			: captured;
	const parts: string[] = [];
	if (armed) {
		const rules = await readSharedRules(env.pluginRoot);
		if (rules !== undefined) parts.push(rules);
		if (message !== undefined) parts.push(message.content);
	}
	const output: HookOutput | undefined =
		parts.length > 0
			? { hook_specific_output: { additional_context: parts.join("\n\n") } }
			: undefined;
	// D1: a post-output finalizer is owed exactly when the startup output is
	// delivered; only then is the capture finalized by that finalizer instead
	// of by this capture write.
	const finalizerOwed = armed && output !== undefined;
	// `captureValid` transitions (D1): never write `false` preemptively;
	// intermediate writes carry the prior value unchanged. `true` is set only
	// for a genuine non-empty capture, in the finalization write — this capture
	// write when no finalizer is owed, otherwise the finalizer below. An empty
	// prompt captures nothing and keeps the prior value.
	const captureValid =
		prompt !== "" && !finalizerOwed ? true : base.captureValid;
	await saveSessionState(env.pluginDataDir, { ...marked, armed, captureValid });
	const afterOutput = finalizerOwed
		? async (): Promise<void> => {
				// The agent-start equivalent: disarm once the startup message has
				// been delivered, so later prompts of the session stay silent. This
				// finalizer write is the capture finalization point: it sets
				// `captureValid:true` only for a genuine non-empty capture. Any
				// error here invalidates best-effort, then fails the turn non-zero.
				try {
					await saveSessionState(env.pluginDataDir, {
						...marked,
						armed: false,
						captureValid: prompt !== "" ? true : base.captureValid,
					});
				} catch (error) {
					await invalidateCaptureValidity(env, sessionId);
					throw error;
				}
			}
		: undefined;
	return { output, afterOutput };
}

/** An explicit denial of a pre-tool call. */
function deny(reason: string): HookOutput {
	return { decision: "deny", reason };
}

/**
 * `pre_tool` (strict): denies subagent, stateless and invalidly-captured calls
 * and overwrites the reserved context argument with the trusted session kind,
 * session id and stored raw inputs. Only the main session writes state — the
 * pre-agent hook matches the `main` agent alias — so a call from a subagent
 * session, one made before any user prompt was captured, or one made while the
 * last attempted user capture did not finalize (`captureValid:false`, D1) finds
 * no trusted state and is denied. A model-filled context argument is always
 * overwritten; the MCP server independently refuses a context that does not
 * match the stored state (including `captureValid:false`). This hook never
 * marks state valid.
 *
 * Never throws: any failure answers with an explicit denial (the strict hook
 * would deny an unexpected exit anyway, but a controlled reason is clearer).
 */
export async function handlePreTool(
	payload: VibeHookPayload,
	env: HookEnv,
): Promise<HookOutput> {
	try {
		const sessionId = requireSessionId(payload);
		const leaf = toolLeaf(payload);
		if (!TOOL_LEAVES.has(leaf)) {
			return deny(
				`holocron: refused — unknown holocron tool "${String(payload.tool_name)}".`,
			);
		}
		const state = await loadSessionState(env.pluginDataDir, sessionId);
		if (state === undefined) {
			return deny(
				"holocron: refused — no trusted holocron session state for this session. Holocron write tools run only in the main session after a captured user prompt; subagent and stateless calls are denied.",
			);
		}
		if (!state.captureValid) {
			// D1: the last attempted genuine-user capture of this session did not
			// finalize (or never did); the stored inputs — including any old
			// quote — are not trusted until a genuine user capture succeeds.
			return deny(
				"holocron: refused — the last user prompt capture of this session did not complete, so the stored inputs are not trusted. Recapture a genuine user prompt before writing.",
			);
		}
		const rawInput = payload.tool_input;
		const toolInput =
			typeof rawInput === "object" &&
			rawInput !== null &&
			!Array.isArray(rawInput)
				? (rawInput as Record<string, unknown>)
				: {};
		const context: WriteContext = {
			kind: "main",
			sessionId,
			inputs: state.inputs,
		};
		return {
			hook_specific_output: {
				tool_input: { ...toolInput, [CONTEXT_ARGUMENT]: context },
			},
		};
	} catch (error) {
		process.stderr.write(
			`holocron pre-tool hook error: ${errorMessage(error)}\n`,
		);
		return deny(
			`holocron: refused — the write guard could not read the trusted session state: ${errorMessage(error)}`,
		);
	}
}

/**
 * `post_tool`: after a successful save, edit or forget, runs core maintenance
 * once and appends only a new reportable lint notice to the tool result.
 * Setup and lint never trigger a second maintenance run, and a failed tool
 * never does either.
 *
 * D2 maintenance ownership: with the Vibe MCP server constructed with
 * `autoMaintenance: false`, this successful post-tool path is the SOLE Vibe
 * write-maintenance caller for save/edit/forget — no MCP write schedules
 * background maintenance. The notice is deduplicated through the one shared
 * persisted `recordPersistedMaintenanceDecision` helper that the explicit MCP
 * lint also uses: it reloads the latest state before recording/saving, so the
 * decision follows `HolocronSession.recordMaintenance` exactly and maintenance
 * never changes `captureValid` or creates trusted state. Residual risk
 * (documented): a failed, timed-out or undelivered post_tool means no
 * maintenance for that write — there is no MCP fallback.
 *
 * The notice text is the core's canonical `lintNoticeContent` helper,
 * parameterized by the adapter's lint command operation name.
 */
export async function handlePostTool(
	payload: VibeHookPayload,
	env: HookEnv,
): Promise<HookResult> {
	if (payload.tool_status !== "success") return { output: undefined };
	const leaf = toolLeaf(payload);
	if (
		leaf !== TOOL_NAMES.save &&
		leaf !== TOOL_NAMES.edit &&
		leaf !== TOOL_NAMES.forget
	) {
		return { output: undefined };
	}
	const sessionId = requireSessionId(payload);
	// Missing trusted state: no maintenance and no notice (existing early
	// return; the shared helper would also decline to create state).
	if ((await loadSessionState(env.pluginDataDir, sessionId)) === undefined) {
		return { output: undefined };
	}
	const configPath = configPathFor(env.pluginDataDir);
	const status = await dataDirStatus(await loadConfig(configPath), {
		configPath,
		setupOperation: VIBE_OPERATIONS.setup,
	});
	if ("problem" in status) return { output: undefined };
	// The sole Vibe write-maintenance run for this write, then the one shared
	// persisted dedup decision (which reloads the latest state first).
	const result = await maintain(status.dataDir);
	const decision = await recordPersistedMaintenanceDecision(
		env.pluginDataDir,
		sessionId,
		result.problems.length,
	);
	if (decision !== true) return { output: undefined };
	return {
		output: {
			hook_specific_output: {
				additional_context: lintNoticeContent(
					result.problems.length,
					status.dataDir,
					VIBE_OPERATIONS.lintCommand,
				),
			},
		},
	};
}

// ---------------------------------------------------------------------------
// Entry point: one JSON payload on stdin, one JSON answer on stdout
// ---------------------------------------------------------------------------

const USAGE =
	"usage: bun src/adapters/vibe/hooks.ts <session-start|pre-agent|pre-tool|post-tool>";

/** Reads all of stdin as UTF-8. */
async function readStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** Maps a Vibe hook event name to the entry-point subcommand. */
function subcommandOf(event: unknown): string | undefined {
	switch (event) {
		case "session_start":
			return "session-start";
		case "pre_agent":
			return "pre-agent";
		case "pre_tool":
			return "pre-tool";
		case "post_tool":
			return "post-tool";
		default:
			return undefined;
	}
}

async function main(argv: readonly string[]): Promise<number> {
	const raw = await readStdin();
	let payload: VibeHookPayload = {};
	if (raw.trim() !== "") {
		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch {
			process.stderr.write("holocron hook: stdin is not valid JSON.\n");
			return 1;
		}
		const record = asRecord(parsed);
		if (record === undefined) {
			process.stderr.write("holocron hook: stdin JSON must be an object.\n");
			return 1;
		}
		payload = record;
	}
	// `main` receives `process.argv.slice(2)`, so the subcommand is argv[0].
	const subcommand = argv[0] ?? subcommandOf(payload.hook_event_name);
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
			case "pre-agent":
				result = await handlePreAgent(payload, env);
				break;
			case "pre-tool":
				result = { output: await handlePreTool(payload, env) };
				break;
			case "post-tool":
				result = await handlePostTool(payload, env);
				break;
			default:
				process.stderr.write(`${USAGE}\n`);
				return 2;
		}
		if (result.output !== undefined) {
			process.stdout.write(`${JSON.stringify(result.output)}\n`);
		}
		// The disarm of the agent-start mapping is persisted only after the
		// output has been delivered, so a crash can never lose an injection.
		if (result.afterOutput !== undefined) await result.afterOutput();
		return 0;
	} catch (error) {
		process.stderr.write(`holocron hook failed: ${errorMessage(error)}\n`);
		if (subcommand === "pre-tool") {
			// The strict pre-tool hook fails closed: an explicit denial.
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
