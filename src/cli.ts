#!/usr/bin/env bun
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { dataDirStatus, loadConfig, saveConfig } from "./config.ts";
import type { HolocronOptions } from "./constants.ts";
import { buildIndex } from "./index-builder.ts";
import { formatLintReport, maintain } from "./lint.ts";
import { runMcpStdio } from "./mcp.ts";
import { ProvenanceStore } from "./provenance.ts";
import { createHolocronService } from "./service.ts";
import { nonBlank } from "./text.ts";

interface ParsedArgs {
	readonly configPath?: string;
	readonly dataDir?: string;
	readonly stateDir?: string;
	readonly session?: string;
	readonly prompt?: string;
	readonly turnKey?: string;
	readonly help: boolean;
	readonly positionals: readonly string[];
}

interface AgyPreInvocationResult {
	readonly injectSteps: readonly { readonly systemMessage: { readonly systemMessage: string } }[];
	readonly terminationBehavior: "";
}

const NOOP_HOOK_RESULT: AgyPreInvocationResult = {
	injectSteps: [],
	terminationBehavior: "",
};

const KNOWN_SUBCOMMANDS = new Set(["lint", "index", "setup", "record-input", "hook", "mcp"]);

const USAGE = `Usage:
  holocron lint [directory] [options]
  holocron <directory> [options]
  holocron index [--prompt <text>] [options]
  holocron setup <path> [options]
  holocron record-input --session <id> [--turn-key <key>] <text | -> [options]
  holocron hook agy-pre-invocation [options]
  holocron mcp [options]

Options:
  --config <path>      Config file path (default: HOLOCRON_CONFIG or XDG config)
  --data-dir <path>    Memory directory override (default: HOLOCRON_DATA_DIR)
  --state-dir <path>   Provenance state directory (default: HOLOCRON_STATE_DIR or XDG state)
  --session <id>       Conversation/session identifier
  --prompt <text>      Prompt text for index scope ranking
  --turn-key <key>     Deduplication key for record-input
  -h, --help           Show this help message`;

function parseArgs(argv: readonly string[]): ParsedArgs {
	let configPath: string | undefined;
	let dataDir: string | undefined;
	let stateDir: string | undefined;
	let session: string | undefined;
	let prompt: string | undefined;
	let turnKey: string | undefined;
	let help = false;
	const positionals: string[] = [];

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") {
			positionals.push(...argv.slice(i + 1));
			break;
		}
		if (arg === "-h" || arg === "--help") {
			help = true;
			continue;
		}
		const takeValue = (): string => {
			const value = argv[++i];
			if (value === undefined) throw new Error(`holocron: missing value for ${arg}`);
			return value;
		};
		if (arg === "--config") configPath = takeValue();
		else if (arg.startsWith("--config=")) configPath = arg.slice("--config=".length);
		else if (arg === "--data-dir") dataDir = takeValue();
		else if (arg.startsWith("--data-dir=")) dataDir = arg.slice("--data-dir=".length);
		else if (arg === "--state-dir") stateDir = takeValue();
		else if (arg.startsWith("--state-dir=")) stateDir = arg.slice("--state-dir=".length);
		else if (arg === "--session") session = takeValue();
		else if (arg.startsWith("--session=")) session = arg.slice("--session=".length);
		else if (arg === "--prompt") prompt = takeValue();
		else if (arg.startsWith("--prompt=")) prompt = arg.slice("--prompt=".length);
		else if (arg === "--turn-key") turnKey = takeValue();
		else if (arg.startsWith("--turn-key=")) turnKey = arg.slice("--turn-key=".length);
		else if (arg === "-") positionals.push(arg);
		else if (arg.startsWith("-")) throw new Error(`holocron: unknown flag "${arg}"`);
		else positionals.push(arg);
	}

	return { configPath, dataDir, stateDir, session, prompt, turnKey, help, positionals };
}

function toOptions(args: ParsedArgs): HolocronOptions {
	return {
		configPath: args.configPath,
		dataDir: args.dataDir,
		stateDir: args.stateDir,
	};
}

function emitHookResult(result: AgyPreInvocationResult): void {
	process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function readStdinText(): Promise<string> {
	return await new Response(Bun.stdin.stream()).text();
}

async function runLintCommand(args: ParsedArgs, explicitDir: string | undefined): Promise<number> {
	let targetDir: string;
	if (explicitDir !== undefined) {
		targetDir = resolve(explicitDir);
	} else {
		const config = await loadConfig(args.configPath, args.dataDir);
		const status = await dataDirStatus(config, args.configPath);
		if ("problem" in status) {
			console.error(status.message);
			return 2;
		}
		targetDir = status.dataDir;
	}
	const result = await maintain(targetDir);
	console.log(formatLintReport(result));
	return result.problems.length > 0 ? 1 : 0;
}

async function runIndexCommand(args: ParsedArgs): Promise<number> {
	const config = await loadConfig(args.configPath, args.dataDir);
	const status = await dataDirStatus(config, args.configPath);
	if ("problem" in status) {
		console.error(status.message);
		return 1;
	}
	console.log(await buildIndex(status.dataDir, args.prompt ?? ""));
	return 0;
}

async function runSetupCommand(args: ParsedArgs, rawPath: string | undefined): Promise<number> {
	if (rawPath === undefined || !rawPath.trim()) {
		console.error("usage: holocron setup <path>");
		return 2;
	}
	const expanded = rawPath.trim().replace(/^~(?=$|\/)/, homedir());
	if (!isAbsolute(expanded)) {
		console.error("holocron: give an absolute path or a path starting with ~.");
		return 2;
	}
	const dataDir = resolve(expanded);
	await mkdir(dataDir, { recursive: true });
	await saveConfig(dataDir, args.configPath);
	console.log(`holocron · dossier mémoire : ${dataDir}`);
	return 0;
}

async function runRecordInputCommand(args: ParsedArgs, rest: readonly string[]): Promise<number> {
	const sessionId = nonBlank(args.session) ?? nonBlank(process.env.HOLOCRON_SESSION_ID);
	if (sessionId === undefined) {
		console.error("usage: holocron record-input --session <id> [--turn-key <key>] <text | ->");
		return 2;
	}
	const rawArg = rest[0];
	if (rawArg === undefined) {
		console.error("usage: holocron record-input --session <id> [--turn-key <key>] <text | ->");
		return 2;
	}
	const text = rawArg === "-" ? await readStdinText() : rest.join(" ");
	const store = new ProvenanceStore(args.stateDir);
	await store.recordUserInput(sessionId, text, args.turnKey);
	return 0;
}

async function runAgyPreInvocationHook(args: ParsedArgs): Promise<number> {
	try {
		const raw = await readStdinText();
		let payload: unknown;
		try {
			payload = raw.trim() ? JSON.parse(raw) : {};
		} catch {
			emitHookResult(NOOP_HOOK_RESULT);
			return 0;
		}
		if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
			emitHookResult(NOOP_HOOK_RESULT);
			return 0;
		}
		const obj = payload as Record<string, unknown>;
		if (obj.invocationNum !== 0) {
			emitHookResult(NOOP_HOOK_RESULT);
			return 0;
		}

		const conversationId =
			typeof obj.conversationId === "string" && obj.conversationId.trim()
				? obj.conversationId
				: (nonBlank(args.session) ?? "default");
		const lastUserInput = typeof obj.lastUserInput === "string" ? obj.lastUserInput : "";
		const turnKey =
			typeof obj.initialNumSteps === "number" && Number.isFinite(obj.initialNumSteps)
				? `${conversationId}:${obj.initialNumSteps}`
				: undefined;

		const service = createHolocronService(toOptions(args));
		if (nonBlank(lastUserInput) !== undefined) {
			await service.provenance.recordUserInput(conversationId, lastUserInput, turnKey);
		}
		const notice = await service.nextStartupNotice(conversationId, lastUserInput);
		if (notice === undefined) {
			emitHookResult(NOOP_HOOK_RESULT);
			return 0;
		}
		emitHookResult({
			injectSteps: [{ systemMessage: { systemMessage: notice.content } }],
			terminationBehavior: "",
		});
		return 0;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		console.error(`holocron hook: ${detail}`);
		emitHookResult(NOOP_HOOK_RESULT);
		return 0;
	}
}

async function main(): Promise<number> {
	let args: ParsedArgs;
	try {
		args = parseArgs(process.argv.slice(2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		console.error(USAGE);
		return 2;
	}

	if (args.help || args.positionals.length === 0) {
		console.log(USAGE);
		return 0;
	}

	const [command, ...rest] = args.positionals;
	if (!KNOWN_SUBCOMMANDS.has(command)) {
		if (rest.length > 0) {
			console.error(`holocron: unknown command "${command}"`);
			console.error(USAGE);
			return 2;
		}
		// Backward-compatible alias: `holocron <directory>` runs lint.
		return runLintCommand(args, command);
	}

	switch (command) {
		case "lint":
			if (rest.length > 1) {
				console.error("usage: holocron lint [directory]");
				return 2;
			}
			return runLintCommand(args, rest[0]);
		case "index":
			if (rest.length > 0) {
				console.error("usage: holocron index [--prompt <text>]");
				return 2;
			}
			return runIndexCommand(args);
		case "setup":
			if (rest.length !== 1) {
				console.error("usage: holocron setup <path>");
				return 2;
			}
			return runSetupCommand(args, rest[0]);
		case "record-input":
			return runRecordInputCommand(args, rest);
		case "hook":
			if (rest[0] !== "agy-pre-invocation" || rest.length !== 1) {
				console.error("usage: holocron hook agy-pre-invocation");
				return 2;
			}
			return runAgyPreInvocationHook(args);
		case "mcp":
			await runMcpStdio(toOptions(args));
			return 0;
		default:
			console.error(`holocron: unknown command "${command}"`);
			return 2;
	}
}

if (import.meta.main) {
	try {
		process.exitCode = await main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 2;
	}
}
