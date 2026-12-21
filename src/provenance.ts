import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defaultStateDir } from "./config.ts";
import { LINT_TOOL, QUOTE_MIN_CHARS, RECENT_INPUTS } from "./constants.ts";
import { readOptionalFile, writeFileAtomic } from "./fs.ts";
import { messageTokens, normalize } from "./text.ts";

export type SessionFlag = "indexInjected" | "setupInjected" | "noticeInjected";

export interface SessionState {
	readonly rawInputs: string[];
	readonly lastTurnKey?: string;
	readonly indexInjected: boolean;
	readonly setupInjected: boolean;
	readonly noticeInjected: boolean;
}

export interface ProvenanceState {
	readonly version: 1;
	readonly lastActiveConversationId?: string;
	readonly reportedLintCount: number;
	readonly pendingLintNotice?: string;
	readonly sessions: Record<string, SessionState>;
}

const PROVENANCE_FILE = "provenance.json";

function emptySession(): SessionState {
	return {
		rawInputs: [],
		indexInjected: false,
		setupInjected: false,
		noticeInjected: false,
	};
}

function emptyState(): ProvenanceState {
	return {
		version: 1,
		reportedLintCount: 0,
		sessions: {},
	};
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

function parseSessionState(value: unknown): SessionState | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const raw = value as Record<string, unknown>;
	if (!isStringArray(raw.rawInputs)) return undefined;
	return {
		rawInputs: raw.rawInputs.slice(-RECENT_INPUTS),
		...(typeof raw.lastTurnKey === "string" ? { lastTurnKey: raw.lastTurnKey } : {}),
		indexInjected: raw.indexInjected === true,
		setupInjected: raw.setupInjected === true,
		noticeInjected: raw.noticeInjected === true,
	};
}

function parseProvenanceState(raw: string): ProvenanceState | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const obj = parsed as Record<string, unknown>;
	if (obj.version !== 1) return undefined;
	if (typeof obj.sessions !== "object" || obj.sessions === null || Array.isArray(obj.sessions)) return undefined;

	const sessions: Record<string, SessionState> = {};
	for (const [id, entry] of Object.entries(obj.sessions)) {
		const session = parseSessionState(entry);
		if (session !== undefined) sessions[id] = session;
	}

	return {
		version: 1,
		...(typeof obj.lastActiveConversationId === "string"
			? { lastActiveConversationId: obj.lastActiveConversationId }
			: {}),
		reportedLintCount: typeof obj.reportedLintCount === "number" ? obj.reportedLintCount : 0,
		...(typeof obj.pendingLintNotice === "string" ? { pendingLintNotice: obj.pendingLintNotice } : {}),
		sessions,
	};
}

export class ProvenanceStore {
	readonly filePath: string;

	constructor(stateDir?: string) {
		this.filePath = join(stateDir ?? defaultStateDir(), PROVENANCE_FILE);
	}

	private async load(): Promise<ProvenanceState> {
		let raw: string | undefined;
		try {
			raw = await readOptionalFile(this.filePath);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			console.error(`holocron: warning: failed to read provenance store ${this.filePath}: ${reason}`);
			return emptyState();
		}
		if (raw === undefined) return emptyState();
		const parsed = parseProvenanceState(raw);
		if (parsed === undefined) {
			console.error(`holocron: warning: corrupt provenance store at ${this.filePath}; failing closed.`);
			return emptyState();
		}
		return parsed;
	}

	private async save(state: ProvenanceState): Promise<void> {
		await mkdir(dirname(this.filePath), { recursive: true });
		await writeFileAtomic(this.filePath, `${JSON.stringify(state, null, 2)}\n`);
	}

	async recordUserInput(conversationId: string, text: string, turnKey?: string): Promise<void> {
		const trimmed = text.trim();
		if (!trimmed) return;
		const state = await this.load();
		const existing = state.sessions[conversationId] ?? emptySession();
		if (turnKey !== undefined && existing.lastTurnKey === turnKey) {
			if (state.lastActiveConversationId === conversationId) return;
			await this.save({ ...state, lastActiveConversationId: conversationId });
			return;
		}
		const updated: SessionState = {
			...existing,
			rawInputs: [...existing.rawInputs, trimmed].slice(-RECENT_INPUTS),
			...(turnKey !== undefined ? { lastTurnKey: turnKey } : {}),
		};
		await this.save({
			...state,
			lastActiveConversationId: conversationId,
			sessions: { ...state.sessions, [conversationId]: updated },
		});
	}

	async getRecentInputs(conversationId?: string): Promise<readonly string[]> {
		const state = await this.load();
		const id = conversationId ?? state.lastActiveConversationId;
		if (id === undefined) return [];
		return state.sessions[id]?.rawInputs ?? [];
	}

	async hasQuote(quote: string, conversationId?: string): Promise<boolean> {
		const normalizedQuote = normalize(quote);
		if (normalizedQuote.length < QUOTE_MIN_CHARS) return false;
		const recent = await this.getRecentInputs(conversationId);
		return recent.some(input => normalize(input).includes(normalizedQuote));
	}

	async hasSetupToken(typed: string, conversationId?: string): Promise<boolean> {
		const recent = await this.getRecentInputs(conversationId);
		return recent.flatMap(raw => messageTokens(raw)).some(token => token === typed);
	}

	async getSessionState(conversationId: string): Promise<SessionState> {
		const state = await this.load();
		return state.sessions[conversationId] ?? emptySession();
	}

	async markSessionFlag(conversationId: string, flag: SessionFlag, value: boolean): Promise<void> {
		const state = await this.load();
		const existing = state.sessions[conversationId] ?? emptySession();
		await this.save({
			...state,
			lastActiveConversationId: conversationId,
			sessions: {
				...state.sessions,
				[conversationId]: { ...existing, [flag]: value },
			},
		});
	}

	async recordLintCount(count: number, dataDir: string): Promise<string | undefined> {
		const state = await this.load();
		if (count > 0 && count !== state.reportedLintCount) {
			const notice = `holocron: the lint found ${count} problem(s) in ${dataDir}. Tell the user in one line to run ${LINT_TOOL}.`;
			await this.save({ ...state, reportedLintCount: count, pendingLintNotice: notice });
			return notice;
		}
		const { pendingLintNotice: _previous, ...rest } = state;
		const next: ProvenanceState =
			count === 0
				? { ...rest, reportedLintCount: 0 }
				: { ...state, reportedLintCount: count };
		await this.save(next);
		return undefined;
	}

	async consumePendingLintNotice(): Promise<string | undefined> {
		const state = await this.load();
		if (state.pendingLintNotice === undefined) return undefined;
		const { pendingLintNotice, ...rest } = state;
		await this.save(rest);
		return pendingLintNotice;
	}

	async resetLintNotice(count: number): Promise<void> {
		const state = await this.load();
		const { pendingLintNotice: _previous, ...rest } = state;
		await this.save({ ...rest, reportedLintCount: count });
	}
}
