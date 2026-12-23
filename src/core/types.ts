/**
 * Shared types of the holocron core.
 *
 * The core is harness-neutral: it imports no adapter package
 * (`@oh-my-pi/pi-coding-agent`, Vibe APIs) and receives every harness-specific
 * name (operation names, skill reference) as a parameter instead of hard-coding
 * it.
 */

/** The core memory files: the keys of `FILES` in constants.ts. */
export type MemoryFile = "KNOWLEDGE" | "TODO" | "GLOSSARY";

/** The files whose entries the edit and forget operations change. */
export type EntryFile = "KNOWLEDGE" | "TODO";

/** A new entry or a section entry of a memory file; blank strings were already treated as absent. */
export interface SaveRequest {
	readonly entry: string;
	readonly section?: string;
}

/** An entry of KNOWLEDGE or TODO: a `###` block from its heading to the next heading of level 3 or higher. */
export interface EntryBlock {
	readonly start: number;
	readonly end: number;
	/** The heading line, trimmed, with its `###` marks. */
	readonly heading: string;
}

/** A KNOWLEDGE entry read back from a file. */
export interface KnowledgeEntry {
	readonly topic: string;
	readonly scope: string;
	readonly category: string | undefined;
	readonly decision: string;
}

/**
 * The names the injected index uses for the write operations and for the skill.
 * Supplied by the harness adapter at call time; the core never hard-codes a
 * harness's qualified tool names.
 */
export interface IndexNames {
	readonly save: string;
	readonly edit: string;
	readonly forget: string;
	readonly skill: string;
}
