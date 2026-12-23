/**
 * Fixed names and paths of the Antigravity (`agy`) plugin adapter.
 *
 * The `agy-plugin/` directory is the native `agy` plugin (`plugin.json`,
 * `hooks.json`, `mcp_config.json`, `rules/`, `skills/`), installed as a
 * symlink to this checkout. Every name the adapter exposes — the MCP tool
 * schemas, the hook matchers in `hooks.json`, the index text and the skill
 * instructions — is derived here so they cannot drift.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HolocronOperations } from "../../core/session.ts";

/** The plugin name declared in `plugin.json`. */
export const PLUGIN_NAME = "holocron";

/** The MCP server key declared in `agy-plugin/mcp_config.json`. */
export const MCP_SOURCE = "holocron";

/** The MCP tool names registered by the Antigravity adapter. */
export const TOOL_NAMES = {
	save: "holocron_save",
	edit: "holocron_edit",
	forget: "holocron_forget",
	setup: "holocron_setup",
	lint: "holocron_lint",
} as const;

/** Server names observed in AGY payloads and declared by the plugin. */
export const AGY_SERVER_NAMES: ReadonlySet<string> = new Set([
	MCP_SOURCE,
	`${PLUGIN_NAME}_${MCP_SOURCE}`,
]);

/** Exact direct tool names mapped to their canonical leaf name. */
export const DIRECT_TOOL_NAMES: ReadonlyMap<string, string> = new Map(
	Object.values(TOOL_NAMES).flatMap((toolName) => [
		[toolName, toolName] as const,
		[`${PLUGIN_NAME}_${toolName}`, toolName] as const,
	]),
);

/**
 * Write tool names that require a verified `captureValid` context and honor
 * `HOLOCRON_ALLOW_WRITES=0`: save/edit/forget/setup write memory, and lint
 * repairs files and rebuilds INDEX.md, so it is a write as well (F3).
 */
export const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
	TOOL_NAMES.save,
	TOOL_NAMES.edit,
	TOOL_NAMES.forget,
	TOOL_NAMES.setup,
	TOOL_NAMES.lint,
]);

/**
 * The reserved tool argument of every holocron tool. The `PreToolUse` hook
 * overwrites it with the trusted session kind, `conversationId` and stored raw
 * inputs; the MCP server refuses any context that does not match the stored
 * session state, so a model-filled value is never trusted.
 */
export const CONTEXT_ARGUMENT = "__holocron_context";

/**
 * Regex matcher mirrored in `agy-plugin/hooks.json` for `PreToolUse`. Matches
 * lazy MCP calls routed through `call_mcp_tool` and the exact direct or
 * plugin-qualified tool names; arbitrary `*_holocron` suffixes do not match.
 */
export const HOOK_MATCH_ALL_TOOLS =
	"^(?:call_mcp_tool|holocron(?:_holocron)?_(?:save|edit|forget|setup|lint))$";

/** File name of the holocron configuration under `PLUGIN_DATA`. */
export const CONFIG_FILE_NAME = "holocron.json";

/** Directory of per-conversation state files under `PLUGIN_DATA`. */
export const SESSIONS_DIR_NAME = "sessions";

/** Configuration file path under one plugin data directory. */
export function configPathFor(pluginDataDir: string): string {
	return join(pluginDataDir, CONFIG_FILE_NAME);
}

/** Per-conversation state directory under one plugin data directory. */
export function sessionsDirFor(pluginDataDir: string): string {
	return join(pluginDataDir, SESSIONS_DIR_NAME);
}

/** Shared rules file injected at the first prompt, relative to `PLUGIN_ROOT`. */
export const SHARED_RULES_PATH = "rules/holocron.md";

/** Skill reference and lint command exposed in Antigravity. */
export const SKILL_NAME = "holocron";
export const LINT_COMMAND = "holocron_lint";

/**
 * Harness operation names injected by `src/core/` into the index, setup
 * instruction and lint notices.
 */
export const AGY_OPERATIONS: HolocronOperations = {
	save: TOOL_NAMES.save,
	edit: TOOL_NAMES.edit,
	forget: TOOL_NAMES.forget,
	setup: TOOL_NAMES.setup,
	skill: SKILL_NAME,
	lintCommand: LINT_COMMAND,
};

/**
 * Finds the plugin root by walking up from a directory until `plugin.json` is
 * found. Works from both `src/` and `dist/` layouts.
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
