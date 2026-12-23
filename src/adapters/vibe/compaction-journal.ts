/**
 * Compaction-journal scanner for the Vibe plugin adapter (T6-F2).
 *
 * Vibe 3.2.7 exposes no compaction hook, payload field or session-id change,
 * but every hook payload carries `transcript_path`, whose append-only JSONL
 * journal records completed `checkpoint-compaction-*` entries.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { splitLines } from "../../core/text.ts";

/**
 * The id prefix of the compaction checkpoint entries the Vibe 3.2.7 session
 * journal projects for compactions (`checkpoint-compaction-<compaction id>`,
 * `kind: "compaction"`; see the decision artifact
 * /tmp/holocron-compaction-decision.md, section 2). This prefix together with
 * the terminal `generationStatus: "completed"` is the detection contract to
 * re-verify on any Vibe upgrade.
 */
export const COMPACTION_CHECKPOINT_PREFIX = "checkpoint-compaction-";

/** Maximum nesting depth of the recursive journal scan (a fail-safe bound). */
const JOURNAL_SCAN_MAX_DEPTH = 10;

/**
 * The last completed compaction checkpoint entry id found in one parsed journal
 * record, in depth-first document order, or null. Journal records wrap the
 * projection deltas (`payload.delta[].entry`), so the scan walks objects and
 * arrays recursively instead of assuming one fixed nesting. Only entries whose
 * `id` starts with `COMPACTION_CHECKPOINT_PREFIX` and whose `generationStatus`
 * is `"completed"` match: an `in_progress` entry alone never matches.
 */
function lastCompactionEntryIdIn(value: unknown, depth = 0): string | null {
	if (
		depth > JOURNAL_SCAN_MAX_DEPTH ||
		typeof value !== "object" ||
		value === null
	) {
		return null;
	}
	if (Array.isArray(value)) {
		let found: string | null = null;
		for (const item of value) {
			const id = lastCompactionEntryIdIn(item, depth + 1);
			if (id !== null) found = id;
		}
		return found;
	}
	const record = value as Record<string, unknown>;
	const id = record.id;
	if (
		typeof id === "string" &&
		id.startsWith(COMPACTION_CHECKPOINT_PREFIX) &&
		record.generationStatus === "completed"
	) {
		return id;
	}
	let found: string | null = null;
	for (const key of Object.keys(record)) {
		const nested = lastCompactionEntryIdIn(record[key], depth + 1);
		if (nested !== null) found = nested;
	}
	return found;
}

/**
 * The id of the newest completed compaction checkpoint entry in the durable
 * session journal under `transcript_path` (`<transcript_path>/journal/*.jsonl`,
 * an append-only JSONL journal), or null. The journal is append-only, so the
 * last match in scan order (files sorted by name, lines in order) is the
 * newest entry.
 *
 * Fail safe: an absent or empty `transcript_path`, a missing, empty or
 * malformed journal, or any read or parse error returns null — detection never
 * throws and never re-arms on its own (a missed detection costs at most one
 * un-injected turn; the next `pre_agent` scans again).
 */
export async function newestCompletedCompactionEntryId(
	rawTranscriptPath: unknown,
): Promise<string | null> {
	if (typeof rawTranscriptPath !== "string" || rawTranscriptPath === "") {
		return null;
	}
	try {
		const journalDir = join(rawTranscriptPath, "journal");
		const names = await readdir(journalDir);
		let newest: string | null = null;
		const files = names.filter((name) => name.endsWith(".jsonl")).sort();
		for (const name of files) {
			const text = await readFile(join(journalDir, name), "utf8");
			for (const line of splitLines(text)) {
				if (line.trim() === "") continue;
				const id = lastCompactionEntryIdIn(JSON.parse(line));
				if (id !== null) newest = id;
			}
		}
		return newest;
	} catch {
		// A missing, unreadable or malformed journal degrades to no detection.
		return null;
	}
}
