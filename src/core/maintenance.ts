/**
 * Maintenance of the holocron core: one run repairs the certain findings,
 * rebuilds INDEX.md, then lints the memory directory.
 *
 * Maintenance never deletes content: repairs only add the format declaration,
 * cut a date line to its date, or rewrite a uniquely resolvable path-form
 * link; everything else is reported for the user's decision. The writes go
 * through the in-process queue's atomic writer (storage.ts), which is scoped
 * to one JavaScript process — no inter-process concurrency is claimed.
 *
 * No adapter import.
 */
import type { LintResult } from "./lint.ts";
import { lintDirectory, rebuildIndexFile, repairDirectory } from "./lint.ts";
import { memoryFiles } from "./storage.ts";

/** Repairs the memory, rebuilds INDEX.md, then lints it: the maintenance run after a write and by the lint command. */
export async function maintain(dataDir: string): Promise<LintResult> {
	const repaired = await repairDirectory(dataDir, await memoryFiles(dataDir));
	await rebuildIndexFile(dataDir, await memoryFiles(dataDir));
	return {
		repaired,
		...(await lintDirectory(dataDir, await memoryFiles(dataDir))),
	};
}
