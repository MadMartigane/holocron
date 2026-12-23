/**
 * Test-only fake of the OMP extension API, shared by the OMP adapter
 * contract tests (tests/adapters/omp.test.ts) and the sequential
 * cross-harness scenario (tests/e2e/shared-memory.test.ts).
 *
 * The fake records every tool and command registration, event handler and
 * emitted message, so a test can drive the adapter without the OMP runtime
 * and assert the reference behavior structurally. `barrier()` drains the
 * core's in-process write queue, so a test can assert the bytes on disk
 * after a write and its post-write maintenance.
 *
 * Extracted from tests/adapters/omp.test.ts (T7-F1): the fuller fake there
 * is the extraction basis, and the e2e scenario reuses it instead of
 * duplicating a reduced copy of the same plumbing.
 */
import type {
	OmpAgentKind,
	OmpCommandOptions,
	OmpCustomMessage,
	OmpExtensionAPI,
	OmpExtensionContext,
	OmpSessionEntry,
	OmpToolDefinition,
	OmpToolResult,
	OmpZod,
	OmpZodType,
} from "../../src/adapters/omp/index.ts";
import { enqueueWrite } from "../../src/core/storage.ts";

/** A schema node recorded by the fake zod, so schemas are asserted structurally. */
export class FakeZodNode implements OmpZodType {
	description: string | undefined = undefined;
	isOptional = false;
	constructor(
		readonly kind: "object" | "string" | "enum",
		readonly shape?: Readonly<Record<string, OmpZodType>>,
		readonly values?: readonly string[],
	) {}
	describe(description: string): this {
		this.description = description;
		return this;
	}
	optional(): this {
		this.isOptional = true;
		return this;
	}
}

export interface SentMessage {
	readonly message: OmpCustomMessage;
	readonly options?:
		| { readonly deliverAs?: "steer" | "followUp" | "nextTurn" | "aside" }
		| undefined;
}

/** A fake OMP extension API recording every registration and emission. */
export class FakeOmp implements OmpExtensionAPI {
	readonly zod: OmpZod = {
		object: (shape) => new FakeZodNode("object", shape),
		string: () => new FakeZodNode("string"),
		enum: (values) => new FakeZodNode("enum", undefined, values),
	};
	readonly tools = new Map<string, OmpToolDefinition<unknown>>();
	readonly commands = new Map<string, OmpCommandOptions>();
	readonly handlers = new Map<
		string,
		(event: unknown, ctx: OmpExtensionContext) => unknown
	>();
	readonly sentMessages: SentMessage[] = [];

	on<E, R>(
		event: string,
		handler: (event: E, ctx: OmpExtensionContext) => R | Promise<R>,
	): void {
		this.handlers.set(event, (e, ctx) => handler(e as E, ctx));
	}

	registerTool<TParams>(tool: OmpToolDefinition<TParams>): void {
		this.tools.set(tool.name, tool);
	}

	registerCommand(name: string, options: OmpCommandOptions): void {
		this.commands.set(name, options);
	}

	sendMessage(
		message: OmpCustomMessage,
		options?: {
			readonly deliverAs?: "steer" | "followUp" | "nextTurn" | "aside";
		},
	): void {
		this.sentMessages.push({ message, options });
	}

	/** Emits an event to its registered handler. */
	async emit(
		event: string,
		e: unknown,
		ctx: OmpExtensionContext,
	): Promise<unknown> {
		const handler = this.handlers.get(event);
		if (handler === undefined) {
			throw new Error(`no handler registered for "${event}"`);
		}
		return await handler(e, ctx);
	}

	/** Calls a registered tool's execute handler. */
	async callTool(
		name: string,
		params: unknown,
		ctx: OmpExtensionContext,
	): Promise<OmpToolResult> {
		const tool = this.tools.get(name);
		if (tool === undefined) {
			throw new Error(`no tool registered as "${name}"`);
		}
		return await tool.execute("tool-call-1", params, undefined, undefined, ctx);
	}

	/** Calls a registered command's handler. */
	async callCommand(name: string, ctx: OmpExtensionContext): Promise<void> {
		const command = this.commands.get(name);
		if (command === undefined) {
			throw new Error(`no command registered as "${name}"`);
		}
		await command.handler("", ctx);
	}
}

export interface UiNotification {
	readonly message: string;
	readonly type: "info" | "warning" | "error" | undefined;
}

/** A fake OMP extension context with a recorded session branch and UI notifications. */
export class FakeContext implements OmpExtensionContext {
	readonly notifications: UiNotification[] = [];
	readonly agent: { readonly kind: OmpAgentKind; readonly id: string };
	readonly sessionManager: {
		getSessionId(): string;
		getBranch(): readonly OmpSessionEntry[];
	};
	readonly ui: {
		notify(message: string, type?: "info" | "warning" | "error"): void;
	};
	constructor(
		kind: OmpAgentKind = "main",
		sessionId = "session-1",
		branch: readonly OmpSessionEntry[] = [],
	) {
		this.agent = { kind, id: kind === "main" ? "Main" : "0-sub" };
		this.sessionManager = {
			getSessionId: () => sessionId,
			getBranch: () => branch,
		};
		this.ui = {
			notify: (message, type) => {
				this.notifications.push({ message, type });
			},
		};
	}
}

/** A queue barrier: runs after every previously enqueued write and maintenance. */
export async function barrier(): Promise<void> {
	await enqueueWrite(async () => undefined);
}
