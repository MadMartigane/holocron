/**
 * Session state of the holocron core: the cached configuration, the startup
 * selection (setup instruction, index, or invalid/missing-directory notice),
 * the explicit rearm state for clear/compaction/new session, the disarm
 * transition of the harness agent-start event, and the post-write lint
 * notification deduplication count.
 *
 * Ported from the reference extension state and startup/rearm behaviour
 * (index.ts:1087-1130) and the `agent_start` disarm transition
 * (index.ts:1233-1236). The harness-specific operation names are supplied as
 * `HolocronOperations`; the core never hard-codes a harness's qualified names.
 *
 * No adapter import.
 */
import {
	type ConfigState,
	type HolocronConfig,
	dataDirStatus,
	loadConfig,
} from "./config.ts";
import { buildIndex } from "./context-index.ts";
import type { SessionContext } from "./provenance.ts";
import type { IndexNames } from "./types.ts";

/**
 * The harness operation names used in injected text and messages: the write
 * operations and the skill (from `IndexNames`), plus the setup operation and
 * the user-invocable lint command.
 */
export interface HolocronOperations extends IndexNames {
	readonly setup: string;
	readonly lintCommand: string;
}

/** The kinds of message the core produces for the harness. */
export type ServiceMessageType = "setup" | "index" | "notice" | "lint";

/** A core message for the harness to inject or deliver. */
export interface ServiceMessage {
	readonly type: ServiceMessageType;
	readonly content: string;
}

/** The instruction injected when no memory directory is configured. */
export function setupInstruction(setupOperation: string): string {
	return `holocron: no memory directory is configured on this machine. In this reply, ask the user once, in their language, for the absolute path of the directory where holocron keeps its Markdown memory. When the user answers with a path, call ${setupOperation} with that path exactly as typed. Write no memory before that.`;
}

/** The extra sentence appended to an invalid or missing-directory notice. */
const NOTICE_HINTS: Readonly<Record<"invalid" | "missing", string>> = {
	invalid: " Tell the user in one line, and write no memory.",
	missing: " Tell the user in one line, and write no memory until it exists.",
};

/** Whether a maintenance problem count is new and nonzero (worth reporting once). */
export function shouldReportLintCount(
	previousCount: number,
	problemCount: number,
): boolean {
	return problemCount > 0 && problemCount !== previousCount;
}

/**
 * The session state of one harness session. Adapters drive it with `start`
 * (session start and session switch, main kind only), `rearm` (session
 * clear and compaction), `disarm` (the harness agent-start event, once the
 * startup message has been delivered) and `startupMessage` (first prompt of
 * a session).
 */
export class HolocronSession {
	private readonly configPath: string;
	private readonly operations: HolocronOperations;
	private currentConfig: ConfigState = null;
	private needsSetup = false;
	private needsIndex = false;
	private currentSessionId: string | undefined = undefined;
	/** The problem count of the last maintenance; a new nonzero count is reported once. */
	private reportedLintCount = 0;

	constructor(options: {
		readonly configPath: string;
		readonly operations: HolocronOperations;
	}) {
		this.configPath = options.configPath;
		this.operations = options.operations;
	}

	/** The cached configuration of this session. */
	get config(): ConfigState {
		return this.currentConfig;
	}

	/** The session identity of the last main `start`, if any. */
	get sessionId(): string | undefined {
		return this.currentSessionId;
	}

	/**
	 * Starts a session: reloads the configuration and arms the startup
	 * selection. Only the main kind starts a session; `indexInContext` tells
	 * the core whether the harness already holds the index (the harness
	 * decides, the core never inspects harness state).
	 */
	async start(ctx: SessionContext, indexInContext: boolean): Promise<void> {
		if (ctx.kind !== "main") return;
		this.currentConfig = await loadConfig(this.configPath);
		this.needsSetup = this.currentConfig === null;
		this.needsIndex = this.currentConfig !== null && !indexInContext;
		this.currentSessionId = ctx.sessionId;
	}

	/**
	 * Rearms the startup selection after a session clear or a compaction: the
	 * setup instruction or the index is selected again at the next prompt.
	 */
	rearm(): void {
		this.needsSetup = this.currentConfig === null;
		this.needsIndex = this.currentConfig !== null;
	}

	/**
	 * Adopts the configuration written by a successful setup and re-arms the
	 * index.
	 */
	acceptConfig(config: HolocronConfig): void {
		this.currentConfig = config;
		this.needsSetup = false;
		this.needsIndex = true;
	}

	/**
	 * Disarms the startup selection when the harness agent starts (the
	 * reference `agent_start` transition, index.ts:1233-1236): both flags are
	 * cleared, so later prompts stay silent until the next `start`, `rearm`
	 * or `acceptConfig`. Adapters call it from their harness agent-start
	 * event; like the reference handler it is unconditional and idempotent.
	 */
	disarm(): void {
		this.needsSetup = false;
		this.needsIndex = false;
	}

	/**
	 * The startup message of the first prompt of a session: the setup
	 * instruction when unset, the index when ready, a notice for an invalid or
	 * missing directory, or undefined when the index is already in context or
	 * the configuration is unset.
	 */
	async startupMessage(prompt: string): Promise<ServiceMessage | undefined> {
		if (this.needsSetup) {
			return {
				type: "setup",
				content: setupInstruction(this.operations.setup),
			};
		}
		if (!this.needsIndex) return undefined;
		const status = await dataDirStatus(this.currentConfig, {
			configPath: this.configPath,
			setupOperation: this.operations.setup,
		});
		if (!("problem" in status)) {
			return {
				type: "index",
				content: await buildIndex(status.dataDir, prompt, this.operations),
			};
		}
		if (status.problem === "unset") return undefined;
		return {
			type: "notice",
			content: status.message + NOTICE_HINTS[status.problem],
		};
	}

	/**
	 * Records the problem count of a maintenance run and returns whether the
	 * harness must be told: only a new nonzero count is reported, once.
	 */
	recordMaintenance(problemCount: number): boolean {
		const report = shouldReportLintCount(this.reportedLintCount, problemCount);
		this.reportedLintCount = problemCount;
		return report;
	}
}
