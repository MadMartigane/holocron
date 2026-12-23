/**
 * Shared environment helpers of the Vibe plugin adapter.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Finds the plugin root by walking up from a directory until a plugin.json is
 * found. Works from both the src/ and the dist/ layouts of the adapter.
 */
export function findPluginRoot(
	startDir: string = dirname(fileURLToPath(import.meta.url)),
): string {
	let dir = startDir;
	for (;;) {
		if (existsSync(join(dir, "plugin.json"))) return dir;
		const parent = dirname(dir);
		if (parent === dir) {
			throw new Error(`holocron: no plugin.json found above ${startDir}.`);
		}
		dir = parent;
	}
}
