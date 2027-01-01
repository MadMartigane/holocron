/**
 * Drop-in OMP adapter of the holocron core.
 *
 * This file is the OMP extension boundary, ported from the reference extension
 * (omp-config/agent/extensions/holocron/index.ts:1087-1347): it registers the
 * four holocron tools and the /holocron-lint command on the OMP extension API,
 * captures the interactive/RPC input events, and maps session events and
 * first-prompt injection onto the core session/service functions. Every memory
 * semantic — formats, entries, scopes, lint, provenance, receipts — lives in
 * src/core/; this adapter contains no copied format, scope, lint or provenance
 * rule implementation.
 *
 * The adapter imports no OMP package. The minimal structural types below
 * mirror only the OMP API surface the reference uses, so this file typechecks
 * against a plain object in tests and runs unchanged inside OMP, which calls
 * the default export with its own extension API (types are erased at runtime).
 * Drop-in installation is documented in omp/README.md.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type ConfigState,
	dataDirStatus,
	loadConfig,
	sameConfigState,
} from "../../core/config.ts";
import {
	RECENT_INPUTS,
	assertMainSession,
	type SessionContext,
	type WriteContext,
} from "../../core/provenance.ts";
import { HolocronService } from "../../core/service.ts";
import type {
	EditInput,
	ForgetInput,
	SaveInput,
	SetupInput,
} from "../../core/service.ts";
import type {
	HolocronOperations,
	ServiceMessage,
	ServiceMessageType,
} from "../../core/session.ts";

// ---------------------------------------------------------------------------
// Minimal structural view of the OMP extension API
// ---------------------------------------------------------------------------

/** The agent kinds OMP reports: "main" for the top-level session, "sub" for subagents. */
export type OmpAgentKind = "main" | "sub";

/** A session branch entry, restricted to the fields the adapter inspects. */
export interface OmpSessionEntry {
	readonly type: string;
	readonly customType?: string | undefined;
}

/** A session lifecycle event (`session_start`, `session_switch`, ...). */
export interface OmpSessionEvent {
	readonly type: string;
}

/** The OMP extension context surface the adapter uses. */
export interface OmpExtensionContext {
	readonly agent: {
		readonly kind: OmpAgentKind;
		readonly id: string;
	};
	readonly sessionManager: {
		getSessionId(): string;
		getBranch(): readonly OmpSessionEntry[];
	};
	readonly ui: {
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
}

/** The OMP `input` event: the user text, with its source. */
export interface OmpInputEvent {
	readonly type: "input";
	readonly text: string;
	readonly source: "interactive" | "rpc" | "extension";
}

/** The OMP `before_agent_start` event. */
export interface OmpBeforeAgentStartEvent {
	readonly type: "before_agent_start";
	readonly reason: "prompt" | "revive";
	readonly prompt: string;
}

/** A custom message payload, as the reference builds it. */
export interface OmpCustomMessage {
	readonly customType: string;
	readonly content: string;
	readonly display: boolean;
	readonly attribution: "agent";
}

/** The tool result the adapter returns. */
export interface OmpToolResult {
	readonly content: readonly { readonly type: "text"; readonly text: string }[];
	readonly details?: unknown;
}

/** A chainable schema node built through `pi.zod`. */
export interface OmpZodType {
	describe(description: string): OmpZodType;
	optional(): OmpZodType;
}

/** The zod surface of the OMP extension API used by the reference schemas. */
export interface OmpZod {
	object(shape: Record<string, OmpZodType>): OmpZodType;
	string(): OmpZodType;
	enum(values: readonly string[]): OmpZodType;
}

/** The cached host approval object accepted by OMP tool registrations. */
export interface OmpToolApproval {
	readonly tier: "read" | "write" | "exec";
	readonly policy: "allow" | "prompt" | "deny";
}

/** A tool registration, restricted to the fields the reference sets. */
export interface OmpToolDefinition<TParams = unknown> {
	readonly name: string;
	readonly label: string;
	readonly description: string;
	readonly parameters: OmpZodType;
	readonly loadMode?: "essential" | "discoverable" | undefined;
	readonly approval?: "read" | "write" | "exec" | OmpToolApproval | undefined;
	execute(
		toolCallId: string,
		params: TParams,
		signal: AbortSignal | undefined,
		onUpdate: ((partialResult: OmpToolResult) => void) | undefined,
		ctx: OmpExtensionContext,
	): Promise<OmpToolResult>;
}

/** A slash command registration. */
export interface OmpCommandOptions {
	readonly description: string;
	handler(args: string, ctx: OmpExtensionContext): void | Promise<void>;
}

/** The OMP extension API surface the adapter registers against. */
export interface OmpExtensionAPI {
	readonly zod: OmpZod;
	on<E, R>(
		event: string,
		handler: (event: E, ctx: OmpExtensionContext) => R | Promise<R>,
	): void;
	registerTool<TParams>(tool: OmpToolDefinition<TParams>): void;
	registerCommand(name: string, options: OmpCommandOptions): void;
	sendMessage(
		message: OmpCustomMessage,
		options?: {
			readonly deliverAs?: "steer" | "followUp" | "nextTurn" | "aside";
		},
	): void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Reference names (index.ts:96-194, 1087-1347)
// ---------------------------------------------------------------------------

const SAVE_TOOL = "holocron_save";
const EDIT_TOOL = "holocron_edit";
const FORGET_TOOL = "holocron_forget";
const SETUP_TOOL = "holocron_setup";
/** The command name OMP registers; the user invokes it as /holocron-lint. */
const LINT_COMMAND = "holocron-lint";

const SETUP_MESSAGE_TYPE = "holocron.setup";
const INDEX_MESSAGE_TYPE = "holocron.index";
const NOTICE_MESSAGE_TYPE = "holocron.notice";
const LINT_MESSAGE_TYPE = "holocron.lint";

/** The harness operation names the core injects into its text and messages. */
const OPERATIONS: HolocronOperations = {
	save: SAVE_TOOL,
	edit: EDIT_TOOL,
	forget: FORGET_TOOL,
	setup: SETUP_TOOL,
	skill: "skill://holocron",
	lintCommand: `/${LINT_COMMAND}`,
};

/** The custom message types the core messages map to. */
const MESSAGE_TYPES: Readonly<Record<ServiceMessageType, string>> = {
	setup: SETUP_MESSAGE_TYPE,
	index: INDEX_MESSAGE_TYPE,
	notice: NOTICE_MESSAGE_TYPE,
	lint: LINT_MESSAGE_TYPE,
};

/** All mutable adapter state belonging to one agent and session identity. */
interface OmpSessionBinding {
	readonly key: string;
	readonly rawInputs: string[];
	readonly service: HolocronService;
	config: ConfigState;
	readonly pending: ServiceMessage[];
	closed: boolean;
	flushing: boolean;
}

// ---------------------------------------------------------------------------
// Harness mapping helpers
// ---------------------------------------------------------------------------

/**
 * The OMP agent directory: `PI_CODING_AGENT_DIR`, or `~/.omp/agent` when the
 * variable is unset — the reference configuration contract (index.ts:13).
 * Exported so tests can prove the fallback without touching the real home.
 */
export function ompAgentDir(
	env: { readonly [key: string]: string | undefined } = process.env,
): string {
	return env.PI_CODING_AGENT_DIR ?? join(homedir(), ".omp", "agent");
}

/** The holocron configuration file path of one adapter instance. */
export function ompConfigPath(
	env: { readonly [key: string]: string | undefined } = process.env,
): string {
	return join(ompAgentDir(env), "holocron.json");
}

/** Maps a core service message to the reference custom message payload. */
function ompMessage(
	message: ServiceMessage,
	display = false,
): OmpCustomMessage {
	return {
		customType: MESSAGE_TYPES[message.type],
		content: message.content,
		display,
		attribution: "agent",
	};
}

/** The trusted session identity of an OMP context, mapped to the core kinds. */
function sessionContextOf(ctx: OmpExtensionContext): SessionContext {
	return {
		kind: ctx.agent.kind === "main" ? "main" : "subagent",
		sessionId: ctx.sessionManager.getSessionId(),
	};
}

/** The trusted write context of an OMP context and the retained raw inputs. */
function writeContextOf(
	ctx: OmpExtensionContext,
	inputs: readonly string[],
): WriteContext {
	return { ...sessionContextOf(ctx), inputs };
}

/**
 * Whether the session branch already holds the injected index since the last
 * compaction. The harness decides; the core never inspects harness state
 * (reference indexInContext, index.ts:1180-1186).
 */
function indexInContext(ctx: OmpExtensionContext): boolean {
	const branch = ctx.sessionManager.getBranch();
	const lastCompactionIndex = branch.findLastIndex(
		(entry) => entry.type === "compaction",
	);
	return branch
		.slice(lastCompactionIndex + 1)
		.some(
			(entry) =>
				entry.type === "custom_message" &&
				entry.customType === INDEX_MESSAGE_TYPE,
		);
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

/**
 * The OMP extension: registers the holocron tools, the /holocron-lint command
 * and the session event handlers on `pi`. OMP loads this module and calls the
 * default export with its extension API.
 */
export default function holocron(pi: OmpExtensionAPI): void {
	const zod = pi.zod;
	// Computed per adapter instance (the reference computes it once at module
	// load, index.ts:13): identical in production, where the extension loads
	// once, and it lets tests point PI_CODING_AGENT_DIR at a temporary
	// directory instead of the real OMP configuration.
	const configPath = ompConfigPath();
	const bindings = new Map<string, OmpSessionBinding>();
	let activeMainKey: string | undefined;

	function keyOf(ctx: OmpExtensionContext): string {
		return JSON.stringify([
			ctx.agent.kind,
			ctx.agent.id,
			ctx.sessionManager.getSessionId(),
		]);
	}

	/** Delivers queued maintenance in FIFO order, retaining a failed head message. */
	async function flushPending(binding: OmpSessionBinding): Promise<void> {
		if (
			binding.closed ||
			binding.flushing ||
			activeMainKey !== binding.key ||
			binding.pending.length === 0
		) {
			return;
		}
		binding.flushing = true;
		try {
			while (
				!binding.closed &&
				activeMainKey === binding.key &&
				binding.pending.length > 0
			) {
				const message = binding.pending[0];
				if (message === undefined) return;
				try {
					await pi.sendMessage(ompMessage(message), {
						deliverAs: "nextTurn",
					});
				} catch {
					return;
				}
				binding.pending.shift();
			}
		} finally {
			binding.flushing = false;
		}
	}

	function receiveNotification(
		binding: OmpSessionBinding,
		message: ServiceMessage,
	): void {
		if (binding.closed) return;
		binding.pending.push(message);
		if (activeMainKey === binding.key) void flushPending(binding);
	}

	function bindingFor(ctx: OmpExtensionContext): OmpSessionBinding {
		const key = keyOf(ctx);
		const existing = bindings.get(key);
		if (existing !== undefined) return existing;
		const binding: OmpSessionBinding = {
			key,
			rawInputs: [],
			service: new HolocronService({
				configPath,
				operations: OPERATIONS,
				notify: (message) => receiveNotification(binding, message),
			}),
			config: null,
			pending: [],
			closed: false,
			flushing: false,
		};
		bindings.set(key, binding);
		return binding;
	}

	/** Activates a main session, reloads its config, then releases its queue. */
	async function startSession(ctx: OmpExtensionContext): Promise<void> {
		if (ctx.agent.kind !== "main") return;
		const binding = bindingFor(ctx);
		activeMainKey = binding.key;
		await binding.service.start(sessionContextOf(ctx), indexInContext(ctx));
		binding.config = binding.service.config;
		await flushPending(binding);
	}

	pi.on("input", (event: OmpInputEvent, ctx) => {
		if (
			ctx.agent.kind !== "main" ||
			(event.source !== "interactive" && event.source !== "rpc")
		) {
			return;
		}
		const binding = bindingFor(ctx);
		binding.rawInputs.push(event.text.trim());
		if (binding.rawInputs.length > RECENT_INPUTS) {
			binding.rawInputs.splice(0, binding.rawInputs.length - RECENT_INPUTS);
		}
	});

	pi.on("session_start", (_event: OmpSessionEvent, ctx) => startSession(ctx));
	pi.on("session_switch", (_event: OmpSessionEvent, ctx) => startSession(ctx));
	pi.on("session_clear", (_event: OmpSessionEvent, ctx) => {
		if (ctx.agent.kind === "main") bindingFor(ctx).service.rearm();
	});
	pi.on("session_compact", (_event: OmpSessionEvent, ctx) => {
		if (ctx.agent.kind === "main") bindingFor(ctx).service.rearm();
	});
	// T4-F1: the agent_start event disarms the startup selection once the
	// startup message has been delivered, like the reference handler
	// (index.ts:1233-1236). The arm state lives in the core session only; the
	// adapter keeps no copy of it.
	pi.on("agent_start", (_event: OmpSessionEvent, ctx) => {
		if (ctx.agent.kind === "main") bindingFor(ctx).service.disarm();
	});
	pi.on("session_shutdown", (_event: OmpSessionEvent, ctx) => {
		const key = keyOf(ctx);
		const binding = bindings.get(key);
		if (binding !== undefined) {
			binding.closed = true;
			binding.pending.length = 0;
			bindings.delete(key);
		}
		if (activeMainKey === key) activeMainKey = undefined;
	});

	pi.on("before_agent_start", async (event: OmpBeforeAgentStartEvent, ctx) => {
		if (ctx.agent.kind !== "main" || event.reason !== "prompt") {
			return undefined;
		}
		const binding = bindingFor(ctx);
		const config = await loadConfig(configPath);
		if (!sameConfigState(config, binding.config)) {
			await binding.service.start(sessionContextOf(ctx), false);
			binding.config = binding.service.config;
		}
		const message = await binding.service.startupMessage(event.prompt);
		return message === undefined ? undefined : { message: ompMessage(message) };
	});

	pi.registerTool<SaveInput>({
		name: SAVE_TOOL,
		label: "holocron",
		description:
			"Add one entry to the holocron memory (KNOWLEDGE, TODO or GLOSSARY). Only when the user's own message asks to save it. Read skill://holocron before the first call of a session.",
		parameters: zod.object({
			quote: zod
				.string()
				.describe(
					"Verbatim excerpt of the user's message that asks for the write, request words included.",
				),
			file: zod
				.enum(["KNOWLEDGE", "TODO", "GLOSSARY"])
				.describe("The memory file to write."),
			entry: zod
				.string()
				.optional()
				.describe("Markdown to add, in the format of skill://holocron."),
			section: zod
				.string()
				.optional()
				.describe("Exact heading line to add under (TODO and GLOSSARY)."),
		}),
		loadMode: "essential",
		approval: { tier: "write", policy: "prompt" },
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const binding = bindingFor(ctx);
			const receipt = await binding.service.save(
				writeContextOf(ctx, binding.rawInputs),
				params,
			);
			return {
				content: [{ type: "text", text: receipt }],
				details: { action: "added" },
			};
		},
	});

	pi.registerTool<EditInput>({
		name: EDIT_TOOL,
		label: "holocron",
		description:
			"Rewrite one KNOWLEDGE or TODO entry, found by its exact heading line. Only when the user's own message asks to change it. Read skill://holocron before the first call of a session.",
		parameters: zod.object({
			quote: zod
				.string()
				.describe(
					"Verbatim excerpt of the user's message that asks for the change, request words included.",
				),
			file: zod
				.enum(["KNOWLEDGE", "TODO"])
				.describe("The memory file of the entry."),
			heading: zod
				.string()
				.describe('Exact heading line of the entry, for example "### Topic".'),
			entry: zod
				.string()
				.describe("The whole new entry, in the format of skill://holocron."),
		}),
		loadMode: "essential",
		approval: { tier: "write", policy: "prompt" },
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const binding = bindingFor(ctx);
			const receipt = await binding.service.edit(
				writeContextOf(ctx, binding.rawInputs),
				params,
			);
			return {
				content: [{ type: "text", text: receipt }],
				details: { action: "replaced" },
			};
		},
	});

	pi.registerTool<ForgetInput>({
		name: FORGET_TOOL,
		label: "holocron",
		description:
			"Delete one KNOWLEDGE or TODO entry by its exact heading line, or one document note by its path in the memory directory. Only when the user's own message asks to forget it.",
		parameters: zod.object({
			quote: zod
				.string()
				.describe(
					"Verbatim excerpt of the user's message that asks for the deletion, request words included.",
				),
			file: zod
				.enum(["KNOWLEDGE", "TODO"])
				.optional()
				.describe("The memory file of the entry (with heading)."),
			heading: zod
				.string()
				.optional()
				.describe("Exact heading line of the entry to delete (with file)."),
			note: zod
				.string()
				.optional()
				.describe(
					"Path of a document note, relative to the memory directory (instead of file and heading).",
				),
		}),
		loadMode: "essential",
		approval: { tier: "write", policy: "prompt" },
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const binding = bindingFor(ctx);
			const receipt = await binding.service.forget(
				writeContextOf(ctx, binding.rawInputs),
				params,
			);
			return {
				content: [{ type: "text", text: receipt }],
				details: { action: "deleted" },
			};
		},
	});

	pi.registerTool<SetupInput>({
		name: SETUP_TOOL,
		label: "holocron",
		description:
			"Store the holocron memory directory the user typed. Only when holocron asked for it and the user answered with a path. After a before/after warning, show it verbatim and call again with confirm set to the user's latest explicit affirmation; the user does not need to retype the path.",
		parameters: zod.object({
			dataDir: zod.string().describe("The path exactly as the user typed it."),
			confirm: zod
				.string()
				.optional()
				.describe(
					"The user's latest explicit affirmation, exactly as typed, after a before/after warning.",
				),
		}),
		loadMode: "essential",
		approval: { tier: "write", policy: "prompt" },
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const binding = bindingFor(ctx);
			const result = await binding.service.setup(
				writeContextOf(ctx, binding.rawInputs),
				params,
			);
			if (result.status === "configured") {
				binding.config = { dataDir: result.dataDir };
			}
			return {
				content: [{ type: "text", text: result.receipt }],
				details: { status: result.status, dataDir: result.dataDir },
			};
		},
	});

	pi.registerCommand(LINT_COMMAND, {
		description:
			"Repair the holocron memory where one correction is certain, rebuild INDEX.md, and list every other problem for a decision.",
		handler: async (_args, ctx) => {
			const sessionContext = sessionContextOf(ctx);
			assertMainSession(sessionContext);
			const binding = bindingFor(ctx);
			// T7: mirrors the reference handler (index.ts:1337-1345) exactly. A
			// configuration problem is notified through the UI and handled; any
			// other failure — an unexpected maintenance error — rejects the
			// command handler, like the reference. The status check uses the
			// core helpers; service.lint() re-checks the configuration and runs
			// the maintenance through the write queue, so an error reaching this
			// point is a maintenance failure, not a configuration problem.
			const status = await dataDirStatus(await loadConfig(configPath), {
				configPath,
				setupOperation: OPERATIONS.setup,
			});
			if ("problem" in status) {
				ctx.ui.notify(status.message, "error");
				return;
			}
			const report = await binding.service.lint();
			await pi.sendMessage(ompMessage({ type: "lint", content: report }, true));
		},
	});
}
