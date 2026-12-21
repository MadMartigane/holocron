/**
 * Stable CLI transport of the holocron core. Two forms:
 *
 * - `bun src/cli.ts lint <dataDir>` — repairs, rebuilds INDEX.md and lints the
 *   memory directory, printing the reference human report. Exit code 0 when no
 *   decision is needed, 1 when problems need a decision, 2 for missing
 *   arguments (usage on stderr).
 * - `bun src/cli.ts rpc --config <path>` — a newline-delimited JSON
 *   request/response transport over stdio for the `index`, `save`, `edit`,
 *   `forget`, `setup` and `lint` operations. stdout carries protocol messages
 *   only; responses are correlated by request ID; an operation error produces
 *   an error response and the transport keeps serving. Core notifications
 *   (post-write lint notices and maintenance failures) are diagnostics and
 *   are written to stderr.
 *
 * The RPC `context` field is trusted-adapter input: the transport is meant to
 * be driven by a harness adapter or hook that supplies the session kind, the
 * session identity and the last raw interactive user inputs. It is not a
 * license for a model to self-authorize — the core still enforces the
 * main-session, provenance and whole-token setup rules on whatever context it
 * receives. See docs/cli.md.
 *
 * There is no migration command and no inter-process lock: a memory directory
 * shared by several processes is only safe for sequential use.
 */
import { createInterface } from "node:readline";
import { resolve } from "node:path";
import { formatLintReport } from "./core/lint.ts";
import { maintain } from "./core/maintenance.ts";
import type { WriteContext } from "./core/provenance.ts";
import { HolocronService } from "./core/service.ts";
import type { HolocronOperations } from "./core/session.ts";
import type { EntryFile, MemoryFile } from "./core/types.ts";

const USAGE = [
	"usage: bun src/cli.ts lint <dataDir>",
	"       bun src/cli.ts rpc --config <path>",
].join("\n");

/**
 * The operation names of the RPC transport: the JSON methods themselves. An
 * adapter embedding the core supplies its own qualified names instead.
 */
const RPC_OPERATIONS: HolocronOperations = {
	save: "save",
	edit: "edit",
	forget: "forget",
	setup: "setup",
	skill: "docs/format.md",
	lintCommand: "lint",
};

// ---------------------------------------------------------------------------
// lint <dataDir>
// ---------------------------------------------------------------------------

/** The standalone lint: repairs, rebuilds INDEX.md, lints, prints the report. */
async function runLint(directory: string | undefined): Promise<number> {
	if (directory === undefined) {
		console.error(USAGE);
		return 2;
	}
	const result = await maintain(resolve(directory));
	console.log(formatLintReport(result));
	return result.problems.length > 0 ? 1 : 0;
}

// ---------------------------------------------------------------------------
// rpc --config <path>
// ---------------------------------------------------------------------------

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
		throw new Error(`holocron rpc: ${field} must be a string.`);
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
		throw new Error(`holocron rpc: ${field} must be a string.`);
	}
	return value;
}

function memoryFileOf(value: unknown): MemoryFile {
	if (value === "KNOWLEDGE" || value === "TODO" || value === "GLOSSARY") {
		return value;
	}
	throw new Error("holocron rpc: file must be KNOWLEDGE, TODO or GLOSSARY.");
}

function entryFileOf(value: unknown): EntryFile {
	if (value === "KNOWLEDGE" || value === "TODO") return value;
	throw new Error("holocron rpc: file must be KNOWLEDGE or TODO.");
}

/**
 * Validates the trusted context of a write request. A missing or malformed
 * context is an operation error: the transport fails closed.
 */
function writeContextOf(value: unknown): WriteContext {
	const record = asRecord(value);
	if (record === undefined) {
		throw new Error("holocron rpc: a trusted context object is required.");
	}
	const { kind, sessionId, inputs } = record;
	if (kind !== "main" && kind !== "subagent") {
		throw new Error('holocron rpc: context.kind must be "main" or "subagent".');
	}
	if (typeof sessionId !== "string") {
		throw new Error("holocron rpc: context.sessionId must be a string.");
	}
	if (!Array.isArray(inputs)) {
		throw new Error(
			"holocron rpc: context.inputs must be an array of strings.",
		);
	}
	const strings: string[] = [];
	for (const input of inputs) {
		if (typeof input !== "string") {
			throw new Error(
				"holocron rpc: context.inputs must be an array of strings.",
			);
		}
		strings.push(input);
	}
	return { kind, sessionId, inputs: strings };
}

type RpcResponse = Record<string, unknown>;

/** Handles one parsed request; always returns a response, never throws. */
async function handleRequest(
	service: HolocronService,
	raw: unknown,
): Promise<RpcResponse> {
	const request = asRecord(raw);
	if (request === undefined) {
		return {
			id: null,
			error: "holocron rpc: request must be a JSON object.",
		};
	}
	const id = request.id ?? null;
	try {
		const params = asRecord(request.params) ?? {};
		switch (request.method) {
			case "index": {
				const prompt = requiredString(params, "prompt");
				return { id, result: { index: await service.index(prompt) } };
			}
			case "save": {
				const context = writeContextOf(params.context);
				await service.start(context, false);
				const receipt = await service.save(context, {
					quote: requiredString(params, "quote"),
					file: memoryFileOf(params.file),
					entry: optionalString(params, "entry"),
					section: optionalString(params, "section"),
				});
				return { id, result: { receipt } };
			}
			case "edit": {
				const context = writeContextOf(params.context);
				await service.start(context, false);
				const receipt = await service.edit(context, {
					quote: requiredString(params, "quote"),
					file: entryFileOf(params.file),
					heading: requiredString(params, "heading"),
					entry: requiredString(params, "entry"),
				});
				return { id, result: { receipt } };
			}
			case "forget": {
				const context = writeContextOf(params.context);
				await service.start(context, false);
				const file =
					params.file === undefined ? undefined : entryFileOf(params.file);
				const receipt = await service.forget(context, {
					quote: requiredString(params, "quote"),
					file,
					heading: optionalString(params, "heading"),
					note: optionalString(params, "note"),
				});
				return { id, result: { receipt } };
			}
			case "setup": {
				const context = writeContextOf(params.context);
				await service.start(context, false);
				const result = await service.setup(
					context,
					requiredString(params, "path"),
				);
				return {
					id,
					result: { receipt: result.receipt, dataDir: result.dataDir },
				};
			}
			case "lint":
				return { id, result: { report: await service.lint() } };
			default:
				return {
					id,
					error: `holocron rpc: unknown method "${String(request.method)}".`,
				};
		}
	} catch (error) {
		return {
			id,
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

/** The RPC transport: newline-delimited JSON requests on stdin, responses on stdout. */
async function runRpc(args: readonly string[]): Promise<number> {
	let configPath: string | undefined;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--config") {
			configPath = args[index + 1];
			index++;
		} else {
			console.error(USAGE);
			return 2;
		}
	}
	if (configPath === undefined) {
		console.error(USAGE);
		return 2;
	}
	const service = new HolocronService({
		configPath,
		operations: RPC_OPERATIONS,
		// Core messages (post-write lint notices and maintenance failures) are
		// diagnostics: they go to stderr so stdout stays a pure
		// newline-delimited JSON protocol stream.
		notify: (message) => {
			process.stderr.write(`[${message.type}] ${message.content}\n`);
		},
	});
	// Load the initial configuration so index and lint work from the first
	// request; write requests reload it from their own trusted context.
	await service.start({ kind: "main", sessionId: "rpc" }, false);
	const lines = createInterface({ input: process.stdin, terminal: false });
	for await (const line of lines) {
		if (line.trim() === "") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			process.stdout.write(
				`${JSON.stringify({ id: null, error: "holocron rpc: malformed JSON request." })}\n`,
			);
			continue;
		}
		const response = await handleRequest(service, parsed);
		process.stdout.write(`${JSON.stringify(response)}\n`);
	}
	return 0;
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function main(argv: readonly string[]): Promise<number> {
	const [command, ...rest] = argv;
	if (command === "lint") return runLint(rest[0]);
	if (command === "rpc") return runRpc(rest);
	console.error(USAGE);
	return 2;
}

if (import.meta.main) {
	process.exitCode = await main(process.argv.slice(2));
}
