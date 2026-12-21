import { realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { configureDataDir, dataDirStatus, defaultConfigPath, loadConfig } from "./config.ts";
import {
	FILES,
	NOTICE_HINTS,
	RECENT_INPUTS,
	REFUSAL_NOT_MAIN,
	REFUSAL_PROVENANCE,
	SETUP_INSTRUCTION,
	SUMMARY_MAX_CHARS,
	type CallContext,
	type EditInput,
	type ForgetInput,
	type HolocronOptions,
	type LintResult,
	type MemoryFile,
	type SaveInput,
	type SaveRequest,
	type SessionKind,
	type StartupNotice,
} from "./constants.ts";
import { applyWrite, forgetTargetOf, notePath, removeEntry, replaceEntry } from "./entries.ts";
import {
	assertWritableFormat,
	enqueueWrite,
	readOptionalFile,
	statOrUndefined,
	templateFor,
	writeFileAtomic,
} from "./fs.ts";
import { buildIndex } from "./index-builder.ts";
import { maintain } from "./lint.ts";
import { ProvenanceStore } from "./provenance.ts";
import { ellipsize, firstLine, nonBlank, requiredText, withoutMarkers } from "./text.ts";

export interface HolocronService {
	readonly provenance: ProvenanceStore;
	readonly configPath: string;
	save(input: SaveInput, ctx?: CallContext): Promise<string>;
	edit(input: EditInput, ctx?: CallContext): Promise<string>;
	forget(input: ForgetInput, ctx?: CallContext): Promise<string>;
	setup(dataDir: string, ctx?: CallContext): Promise<string>;
	lint(ctx?: CallContext): Promise<LintResult>;
	nextStartupNotice(conversationId: string, prompt: string): Promise<StartupNotice | undefined>;
}

export function createHolocronService(options: HolocronOptions = {}): HolocronService {
	const configPath = options.configPath ?? defaultConfigPath();
	const dataDirOverride = options.dataDir;
	const provenance = new ProvenanceStore(options.stateDir);

	function resolveSessionKind(ctx?: CallContext): SessionKind {
		if (ctx?.sessionKind !== undefined) return ctx.sessionKind;
		if (options.sessionKind !== undefined) return options.sessionKind;
		return process.env.HOLOCRON_ALLOW_WRITES === "0" ? "subagent" : "main";
	}

	function assertMainSession(ctx?: CallContext): void {
		if (resolveSessionKind(ctx) !== "main") throw new Error(REFUSAL_NOT_MAIN);
	}

	async function requireDataDir(): Promise<string> {
		const config = await loadConfig(configPath, dataDirOverride);
		const status = await dataDirStatus(config, configPath, dataDirOverride);
		if ("problem" in status) throw new Error(status.message);
		return status.dataDir;
	}

	async function assertProvenance(quote: string, conversationId?: string): Promise<void> {
		const accepted = options.checkQuote
			? await options.checkQuote(quote, conversationId)
			: await provenance.hasQuote(quote, conversationId);
		if (!accepted) throw new Error(REFUSAL_PROVENANCE);
	}

	async function runMaintenance(dataDir: string): Promise<void> {
		const result = await enqueueWrite(() => maintain(dataDir));
		await provenance.recordLintCount(result.problems.length, dataDir);
	}

	async function updateFile(dataDir: string, file: MemoryFile, change: (text: string) => string): Promise<void> {
		const path = join(dataDir, FILES[file]);
		await enqueueWrite(async () => {
			const text = (await readOptionalFile(path)) ?? templateFor(file);
			assertWritableFormat(FILES[file], text);
			await writeFileAtomic(path, change(text));
		});
		await runMaintenance(dataDir);
	}

	async function save(input: SaveInput, ctx?: CallContext): Promise<string> {
		assertMainSession(ctx);
		const dataDir = await requireDataDir();
		await assertProvenance(input.quote, ctx?.conversationId);
		const request: SaveRequest = { entry: requiredText(input.entry, "entry"), section: nonBlank(input.section) };
		await updateFile(dataDir, input.file, text => applyWrite(input.file, text, request));
		const summary = ellipsize(withoutMarkers(firstLine(request.entry)), SUMMARY_MAX_CHARS, SUMMARY_MAX_CHARS);
		return `holocron · ajouté à ${FILES[input.file]} · ${summary}`;
	}

	async function edit(input: EditInput, ctx?: CallContext): Promise<string> {
		assertMainSession(ctx);
		const dataDir = await requireDataDir();
		await assertProvenance(input.quote, ctx?.conversationId);
		const heading = requiredText(input.heading, "heading");
		const entry = requiredText(input.entry, "entry");
		await updateFile(dataDir, input.file, text => replaceEntry(text, input.file, heading, entry));
		const summary = ellipsize(withoutMarkers(firstLine(entry)), SUMMARY_MAX_CHARS, SUMMARY_MAX_CHARS);
		return `holocron · remplacé dans ${FILES[input.file]} · ${withoutMarkers(heading)} → ${summary}`;
	}

	async function forget(input: ForgetInput, ctx?: CallContext): Promise<string> {
		assertMainSession(ctx);
		const dataDir = await requireDataDir();
		await assertProvenance(input.quote, ctx?.conversationId);
		const target = forgetTargetOf(input);
		if (target.kind === "note") {
			const relativePath = notePath(dataDir, target.note);
			const path = join(dataDir, relativePath);
			const realDataDir = await realpath(dataDir);
			let realParent: string;
			try {
				realParent = await realpath(dirname(path));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") {
					throw new Error(`holocron: note "${relativePath}" not found.`);
				}
				throw error;
			}
			const realRel = relative(realDataDir, realParent);
			if (isAbsolute(realRel) || realRel === ".." || realRel.startsWith(`..${sep}`)) {
				throw new Error(`holocron: "${target.note}" resolves outside the memory directory.`);
			}
			if (!(await statOrUndefined(path))?.isFile()) throw new Error(`holocron: note "${relativePath}" not found.`);
			await enqueueWrite(() => rm(path));
			await runMaintenance(dataDir);
			return `holocron · supprimé · ${relativePath}`;
		}
		const { file, heading } = target;
		await updateFile(dataDir, file, text => removeEntry(text, file, heading));
		return `holocron · supprimé de ${FILES[file]} · ${withoutMarkers(heading)}`;
	}

	async function setup(typedPath: string, ctx?: CallContext): Promise<string> {
		assertMainSession(ctx);
		const config = await loadConfig(configPath, dataDirOverride);
		if (config !== null) {
			throw new Error(`holocron: already configured; edit ${configPath} to change the memory directory.`);
		}
		const typed = typedPath.trim();
		const accepted = options.checkSetupToken
			? await options.checkSetupToken(typed, ctx?.conversationId)
			: await provenance.hasSetupToken(typed, ctx?.conversationId);
		if (!accepted) {
			throw new Error(
				`holocron: refused, the path must be typed as a whole word in one of the user's last ${RECENT_INPUTS} messages.`,
			);
		}
		return await configureDataDir(typed, configPath);
	}

	async function lint(ctx?: CallContext): Promise<LintResult> {
		assertMainSession(ctx);
		const dataDir = await requireDataDir();
		const result = await enqueueWrite(() => maintain(dataDir));
		await provenance.resetLintNotice(result.problems.length);
		return result;
	}

	async function nextStartupNotice(conversationId: string, prompt: string): Promise<StartupNotice | undefined> {
		const config = await loadConfig(configPath, dataDirOverride);
		const session = await provenance.getSessionState(conversationId);

		if (config === null && !session.setupInjected) {
			await provenance.markSessionFlag(conversationId, "setupInjected", true);
			return { kind: "setup", content: SETUP_INSTRUCTION };
		}

		if (config !== null) {
			const status = await dataDirStatus(config, configPath, dataDirOverride);
			if ("problem" in status && status.problem !== "unset" && !session.noticeInjected) {
				await provenance.markSessionFlag(conversationId, "noticeInjected", true);
				return { kind: "notice", content: status.message + NOTICE_HINTS[status.problem] };
			}
			if (!("problem" in status) && !session.indexInjected) {
				await provenance.markSessionFlag(conversationId, "indexInjected", true);
				return { kind: "index", content: await buildIndex(status.dataDir, prompt) };
			}
		}

		const pendingLint = await provenance.consumePendingLintNotice();
		if (pendingLint !== undefined) {
			return { kind: "lint", content: pendingLint };
		}

		return undefined;
	}

	return {
		provenance,
		configPath,
		save,
		edit,
		forget,
		setup,
		lint,
		nextStartupNotice,
	};
}
