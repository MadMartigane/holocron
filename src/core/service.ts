/**
 * Write service of the holocron core: save, edit, forget, setup, lint and
 * index, driven by a trusted `WriteContext` and serialized through the
 * in-process write queue with atomic storage.
 *
 * Every refusal (non-main session, provenance, format, traversal, ambiguous
 * heading) happens before any write, so a refused operation leaves the memory
 * bytes unchanged. Post-write maintenance is scheduled through `enqueueWrite`
 * — the same queue as the writes — so it cannot interleave with a queued write
 * in this process (T3 micro-review constraint); no inter-process lock is
 * added. The scheduling defaults to on (`autoMaintenance`, the OMP/CLI
 * default); an adapter that opts out (`autoMaintenance: false`, the Vibe MCP
 * server) performs its write maintenance explicitly, and explicit lint is
 * available as `lintWithCount` (with `lint` as the recording compatibility
 * wrapper). Ported from the reference write/setup/session behaviour
 * (index.ts:1087-1347).
 *
 * No adapter import.
 */
import { mkdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
	type ConfigReference,
	type ConfigState,
	dataDirStatus,
	loadConfig,
	notePath,
	resolveSetupPath,
	sameConfigState,
	writeConfig,
} from "./config.ts";
import { FILES } from "./constants.ts";
import { buildIndex } from "./context-index.ts";
import { applyWrite, removeEntry, replaceEntry } from "./entries.ts";
import { formatLintReport } from "./lint.ts";
import { maintain } from "./maintenance.ts";
import { assertWritableFormat, templateFor } from "./markdown.ts";
import {
	assertMainSession,
	assertProvenance,
	assertSetupConfirmation,
	assertSetupPath,
	type SessionContext,
	type WriteContext,
} from "./provenance.ts";
import {
	HolocronSession,
	type HolocronOperations,
	type ServiceMessage,
} from "./session.ts";
import {
	enqueueWrite,
	lstatOrUndefined,
	readOptionalFile,
	writeFileAtomic,
} from "./storage.ts";
import type { EntryFile, MemoryFile, SaveRequest } from "./types.ts";
import {
	ellipsize,
	errorMessage,
	firstLine,
	nonBlank,
	requiredText,
	withoutMarkers,
} from "./text.ts";

/** Maximum characters of the entry summary in a receipt. */
const SUMMARY_MAX_CHARS = 80;

/** The raw fields of a save call. `file` is validated by the service. */
export interface SaveInput {
	readonly quote: string;
	readonly file: MemoryFile;
	readonly entry?: string | undefined;
	readonly section?: string | undefined;
}

/** The raw fields of an edit call: the entry headed by `heading` is replaced by `entry`. */
export interface EditInput {
	readonly quote: string;
	readonly file: EntryFile;
	readonly heading: string;
	readonly entry: string;
}

/** The raw fields of a forget call: an entry by file and heading, or a document note by its path. */
export interface ForgetInput {
	readonly quote: string;
	readonly file?: EntryFile | undefined;
	readonly heading?: string | undefined;
	readonly note?: string | undefined;
}

/** A forget target: an entry by file and heading, or a document note by its path. */
export type ForgetTarget =
	| {
			readonly kind: "entry";
			readonly file: EntryFile;
			readonly heading: string;
	  }
	| { readonly kind: "note"; readonly note: string };

/** The raw fields of a setup call. `confirm` is the latest raw user answer. */
export interface SetupInput {
	readonly dataDir: string;
	readonly confirm?: string | undefined;
}

/** The result of initial setup, a confirmed overwrite, or a warning. */
export type SetupResult =
	| {
			readonly status: "configured";
			readonly receipt: string;
			readonly dataDir: string;
	  }
	| {
			readonly status: "confirmationRequired";
			readonly receipt: string;
			readonly dataDir: string;
			readonly currentDataDir: string | null;
	  };

interface PendingSetup {
	readonly target: string;
	readonly current: ConfigState;
	readonly inputs: readonly string[];
}

/** Options of the write service. */
export interface ServiceOptions {
	/** The configuration file path, supplied by the adapter. */
	readonly configPath: string;
	/** The harness operation names used in injected text and messages. */
	readonly operations: HolocronOperations;
	/** Delivers core messages (post-write lint notifications); defaults to a no-op. */
	readonly notify?: ((message: ServiceMessage) => void) | undefined;
	/** The home directory used to expand `~` in setup; defaults to the OS home. */
	readonly homeDirectory?: string | undefined;
	/**
	 * Whether post-write maintenance is scheduled automatically after
	 * save/edit/forget; defaults to `true` (the OMP and CLI default). The Vibe
	 * MCP server opts out with `autoMaintenance: false` so its successful
	 * `post_tool` hook is the sole write-maintenance caller for those writes;
	 * explicit lint is never disabled by this option.
	 */
	readonly autoMaintenance?: boolean | undefined;
}

/**
 * The one canonical post-write lint notice of the core, parameterized by the
 * harness's lint command operation name. The service's post-write
 * notification (`scheduleMaintenance`) and the Vibe post-tool hook both
 * produce it through this helper, so the wording cannot drift between the
 * core and the adapters (T6-F3).
 */
export function lintNoticeContent(
	problemCount: number,
	dataDir: string,
	lintCommand: string,
): string {
	return `holocron: the lint found ${problemCount} problem(s) in ${dataDir}. Tell the user in one line to run ${lintCommand}.`;
}

/** Refuses a memory file that is not KNOWLEDGE, TODO or GLOSSARY. */
function assertMemoryFile(file: unknown): asserts file is MemoryFile {
	if (file !== "KNOWLEDGE" && file !== "TODO" && file !== "GLOSSARY") {
		throw new Error(
			`holocron: unknown memory file "${String(file)}"; expected KNOWLEDGE, TODO or GLOSSARY.`,
		);
	}
}

/** Refuses an entry file that is not KNOWLEDGE or TODO. */
function assertEntryFile(file: unknown): asserts file is EntryFile {
	if (file !== "KNOWLEDGE" && file !== "TODO") {
		throw new Error(
			`holocron: unknown entry file "${String(file)}"; expected KNOWLEDGE or TODO.`,
		);
	}
}

/** The forget target of a call: a note alone, or file and heading together. */
function forgetTargetOf(input: ForgetInput): ForgetTarget {
	const note = nonBlank(input.note);
	const heading = nonBlank(input.heading);
	if (note !== undefined && input.file === undefined && heading === undefined) {
		return { kind: "note", note };
	}
	if (input.file !== undefined && heading !== undefined && note === undefined) {
		return { kind: "entry", file: input.file, heading };
	}
	throw new Error(
		"holocron: give file and heading to forget an entry, or note to forget a document note.",
	);
}

/**
 * The write service. Adapters drive the session state through `start`,
 * `rearm`, `disarm` and `startupMessage`, and call the operations with a
 * trusted `WriteContext`.
 */
export class HolocronService {
	private readonly configPath: string;
	private readonly operations: HolocronOperations;
	private readonly notify: (message: ServiceMessage) => void;
	private readonly homeDirectory: string;
	private readonly autoMaintenance: boolean;
	private readonly sessionState: HolocronSession;
	private readonly pendingSetups = new Map<string, PendingSetup>();

	constructor(options: ServiceOptions) {
		this.configPath = options.configPath;
		this.operations = options.operations;
		this.notify = options.notify ?? (() => undefined);
		this.homeDirectory = options.homeDirectory ?? homedir();
		this.autoMaintenance = options.autoMaintenance ?? true;
		this.sessionState = new HolocronSession({
			configPath: options.configPath,
			operations: options.operations,
		});
	}

	/** The effective configuration cached by this service session. */
	get config(): ConfigState {
		return this.sessionState.config;
	}

	/** Starts a session (session start and session switch, main kind only). */
	async start(ctx: SessionContext, indexInContext: boolean): Promise<void> {
		if (ctx.kind === "main") this.pendingSetups.delete(ctx.sessionId);
		await this.sessionState.start(ctx, indexInContext);
	}

	/** Rearms the startup selection after a session clear or a compaction. */
	rearm(): void {
		this.pendingSetups.clear();
		this.sessionState.rearm();
	}

	/** Disarms the startup selection once the harness agent has started. */
	disarm(): void {
		this.sessionState.disarm();
	}

	/** The startup message of the first prompt of a session. */
	async startupMessage(prompt: string): Promise<ServiceMessage | undefined> {
		return this.sessionState.startupMessage(prompt);
	}

	private reference(): ConfigReference {
		return {
			configPath: this.configPath,
			setupOperation: this.operations.setup,
		};
	}

	private async requireDataDir(): Promise<string> {
		const status = await dataDirStatus(
			await loadConfig(this.configPath),
			this.reference(),
		);
		if ("problem" in status) throw new Error(status.message);
		return status.dataDir;
	}

	/**
	 * Maintains the memory without blocking the write: the harness hears of a
	 * new nonzero problem count once. Maintenance runs through the same
	 * in-process queue as the writes, so it cannot interleave with a queued
	 * write in this process. A no-op when the service opted out of automatic
	 * scheduling (`autoMaintenance: false`, the Vibe MCP server): there the
	 * adapter's successful post-tool path is the sole write-maintenance caller.
	 */
	private scheduleMaintenance(dataDir: string): void {
		if (!this.autoMaintenance) return;
		void enqueueWrite(() => maintain(dataDir)).then(
			({ problems }) => {
				if (this.sessionState.recordMaintenance(problems.length)) {
					this.notify({
						type: "lint",
						content: lintNoticeContent(
							problems.length,
							dataDir,
							this.operations.lintCommand,
						),
					});
				}
			},
			(error: unknown) => {
				const reason = errorMessage(error);
				this.notify({
					type: "lint",
					content: `holocron: maintenance after the write failed: ${reason}. Tell the user in one line.`,
				});
			},
		);
	}

	/** Changes one memory file through the write queue: `change` gets its current text and returns the new one. */
	private async updateFile(
		dataDir: string,
		file: MemoryFile,
		change: (text: string) => string,
	): Promise<void> {
		const path = join(dataDir, FILES[file]);
		await enqueueWrite(async () => {
			const text = (await readOptionalFile(path)) ?? templateFor(file);
			assertWritableFormat(FILES[file], text);
			await writeFileAtomic(path, change(text));
		});
		this.scheduleMaintenance(dataDir);
	}

	/** Saves a new entry; returns the exact French receipt. */
	async save(ctx: WriteContext, input: SaveInput): Promise<string> {
		assertMainSession(ctx);
		assertMemoryFile(input.file);
		const dataDir = await this.requireDataDir();
		assertProvenance(ctx, input.quote);
		const entry = requiredText(input.entry, "entry");
		const section = nonBlank(input.section);
		const request: SaveRequest =
			section === undefined ? { entry } : { entry, section };
		await this.updateFile(dataDir, input.file, (text) =>
			applyWrite(input.file, text, request),
		);
		const summary = ellipsize(
			withoutMarkers(firstLine(entry)),
			SUMMARY_MAX_CHARS,
			SUMMARY_MAX_CHARS,
		);
		return `holocron · ajouté à ${FILES[input.file]} · ${summary}`;
	}

	/** Rewrites one KNOWLEDGE or TODO entry; returns the exact French receipt. */
	async edit(ctx: WriteContext, input: EditInput): Promise<string> {
		assertMainSession(ctx);
		assertEntryFile(input.file);
		const dataDir = await this.requireDataDir();
		assertProvenance(ctx, input.quote);
		const heading = requiredText(input.heading, "heading");
		const entry = requiredText(input.entry, "entry");
		await this.updateFile(dataDir, input.file, (text) =>
			replaceEntry(text, input.file, heading, entry),
		);
		const summary = ellipsize(
			withoutMarkers(firstLine(entry)),
			SUMMARY_MAX_CHARS,
			SUMMARY_MAX_CHARS,
		);
		return `holocron · remplacé dans ${FILES[input.file]} · ${withoutMarkers(heading)} → ${summary}`;
	}

	/** Deletes one entry or one document note; returns the exact French receipt. */
	async forget(ctx: WriteContext, input: ForgetInput): Promise<string> {
		assertMainSession(ctx);
		if (input.file !== undefined) assertEntryFile(input.file);
		const dataDir = await this.requireDataDir();
		assertProvenance(ctx, input.quote);
		const target = forgetTargetOf(input);
		if (target.kind === "note") {
			const relativePath = notePath(dataDir, target.note);
			const path = join(dataDir, relativePath);
			await enqueueWrite(async () => {
				const realDataDir = await realpath(dataDir);
				let realParent: string;
				try {
					realParent = await realpath(dirname(path));
				} catch (error) {
					if (
						error instanceof Error &&
						"code" in error &&
						error.code === "ENOENT"
					) {
						throw new Error(`holocron: note "${relativePath}" not found.`);
					}
					throw error;
				}
				const relParent = relative(realDataDir, realParent);
				if (
					isAbsolute(relParent) ||
					relParent === ".." ||
					relParent.startsWith(`..${sep}`)
				) {
					throw new Error(
						`holocron: "${target.note}" is not a document note of the memory directory.`,
					);
				}
				const stats = await lstatOrUndefined(path);
				if (stats === undefined) {
					throw new Error(`holocron: note "${relativePath}" not found.`);
				}
				if (!stats.isFile() || stats.isSymbolicLink()) {
					throw new Error(
						`holocron: "${target.note}" is not a document note of the memory directory.`,
					);
				}
				await rm(path);
			});
			this.scheduleMaintenance(dataDir);
			return `holocron · supprimé · ${relativePath}`;
		}
		const { file, heading } = target;
		await this.updateFile(dataDir, file, (text) =>
			removeEntry(text, file, heading),
		);
		return `holocron · supprimé de ${FILES[file]} · ${withoutMarkers(heading)}`;
	}

	/**
	 * Stores the memory directory the user typed as a whole token. Changing an
	 * existing valid or invalid configuration first returns a before/after
	 * warning without writing; a later explicit user affirmation confirms it.
	 */
	async setup(ctx: WriteContext, input: SetupInput): Promise<SetupResult> {
		assertMainSession(ctx);
		const typed = input.dataDir.trim();
		const dataDir = resolveSetupPath(typed, this.homeDirectory);
		return enqueueWrite(async (): Promise<SetupResult> => {
			const commit = async (): Promise<SetupResult> => {
				await mkdir(dataDir, { recursive: true });
				await writeConfig(this.configPath, dataDir);
				this.sessionState.acceptConfig({ dataDir });
				this.pendingSetups.delete(ctx.sessionId);
				return {
					status: "configured",
					receipt: `holocron · dossier mémoire : ${dataDir}`,
					dataDir,
				};
			};

			if (input.confirm === undefined) {
				assertSetupPath(ctx, typed);
				const current = await loadConfig(this.configPath);
				if (
					current === null ||
					(current !== "invalid" && current.dataDir === dataDir)
				) {
					return commit();
				}
				this.pendingSetups.set(ctx.sessionId, {
					target: dataDir,
					current,
					inputs: [...ctx.inputs],
				});
				const currentDataDir = current === "invalid" ? null : current.dataDir;
				const before =
					current === "invalid"
						? `${this.configPath} (configuration invalide)`
						: current.dataDir;
				return {
					status: "confirmationRequired",
					receipt: `holocron · confirmation requise — avant : ${before} ; après : ${dataDir}. Rien n’a été écrit. Répondez explicitement « oui » pour confirmer.`,
					dataDir,
					currentDataDir,
				};
			}

			const pending = this.pendingSetups.get(ctx.sessionId);
			if (pending === undefined || pending.target !== dataDir) {
				throw new Error(
					`holocron: refused, no memory directory change to ${dataDir} is waiting for confirmation; call ${this.operations.setup} again with only the path to get the before/after warning.`,
				);
			}
			assertSetupConfirmation(ctx, input.confirm, pending.inputs);
			const current = await loadConfig(this.configPath);
			if (!sameConfigState(current, pending.current)) {
				throw new Error(
					`holocron: refused, the configuration changed since the warning; call ${this.operations.setup} again with only the path to get a fresh one.`,
				);
			}
			return commit();
		});
	}

	/**
	 * Explicit lint: repairs the memory, rebuilds INDEX.md and lints it, through
	 * the write queue; returns the human report and the problem count of that
	 * same run. Reloads the configuration file, unlike the session-cached
	 * operations, like the reference lint command. Does NOT record the
	 * notification dedup decision itself — the caller decides: the `lint`
	 * compatibility wrapper records it on the service session (OMP/CLI
	 * in-memory behavior), while the Vibe adapter routes the count through its
	 * persisted session-state decision.
	 */
	async lintWithCount(): Promise<{ report: string; problemCount: number }> {
		const status = await dataDirStatus(
			await loadConfig(this.configPath),
			this.reference(),
		);
		if ("problem" in status) throw new Error(status.message);
		const result = await enqueueWrite(() => maintain(status.dataDir));
		return {
			report: formatLintReport(result),
			problemCount: result.problems.length,
		};
	}

	/**
	 * Compatibility wrapper of `lintWithCount`: performs the explicit lint,
	 * records the dedup decision on the service session once, and returns the
	 * report. OMP and the CLI keep their current in-memory dedup behavior
	 * through this wrapper.
	 */
	async lint(): Promise<string> {
		const { report, problemCount } = await this.lintWithCount();
		this.sessionState.recordMaintenance(problemCount);
		return report;
	}

	/** Builds the context index for a prompt in the configured memory. */
	async index(prompt: string): Promise<string> {
		const dataDir = await this.requireDataDir();
		return buildIndex(dataDir, prompt, this.operations);
	}
}
