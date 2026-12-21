/**
 * Fixed names and paths of the Vibe plugin adapter.
 *
 * The repository root is a `holocron` Agent Plugins 1.0 package (plugin.json).
 * Vibe derives the tool group of a plugin's MCP server as
 * `plugin_<toolNamespace>_<sourceId>` (vibe/core/plugins/_naming.py,
 * `plugin_mcp_group_name`): with one MCP source and no collision with a claimed
 * namespace, the base name is kept, so the qualified tool names are
 * `<group>.<tool>`. Every name the adapter exposes — the MCP tool schemas, the
 * hook matchers in ai.mistral.vibe/hooks.toml, the index text and the skill
 * instructions — is derived here, so they cannot drift: the contract tests pin
 * the manifests and the skill to these constants.
 *
 * The adapter imports no Vibe package; the naming rules above are the verified
 * local Vibe 3.2.7 contract (see the task plan, T6 "Reuse").
 */
import { join } from "node:path";
import type { HolocronOperations } from "../../core/session.ts";

/** The plugin name of the Agent Plugins 1.0 package (plugin.json `name`). */
export const PLUGIN_NAME = "holocron";

/** The fixed tool namespace declared in plugin.json (`ai.mistral.vibe.toolNamespace`). */
export const TOOL_NAMESPACE = "holocron";

/** The fixed MCP server source id: the key of mcp.json `mcpServers`. */
export const MCP_SOURCE = "holocron";

/**
 * The tool group Vibe derives for this plugin's MCP server:
 * `plugin_<namespace>_<source>`. With the single source `holocron` and no
 * collision with a claimed namespace, Vibe keeps the base name.
 */
export const TOOL_GROUP = `plugin_${TOOL_NAMESPACE}_${MCP_SOURCE}`;

/** The leaf tool names the MCP server registers; Vibe qualifies them with `TOOL_GROUP`. */
export const TOOL_NAMES = {
	save: "save",
	edit: "edit",
	forget: "forget",
	setup: "setup",
	lint: "lint",
} as const;

/** The qualified tool names Vibe exposes for this plugin's tools. */
export const QUALIFIED_TOOLS = {
	save: `${TOOL_GROUP}.${TOOL_NAMES.save}`,
	edit: `${TOOL_GROUP}.${TOOL_NAMES.edit}`,
	forget: `${TOOL_GROUP}.${TOOL_NAMES.forget}`,
	setup: `${TOOL_GROUP}.${TOOL_NAMES.setup}`,
	lint: `${TOOL_GROUP}.${TOOL_NAMES.lint}`,
} as const;

/** The leaf names of all five holocron tools of the group. */
export const TOOL_LEAVES: ReadonlySet<string> = new Set(
	Object.values(TOOL_NAMES),
);

/**
 * The leaf names of the write tools that carry the trusted write context to the
 * core (`save`, `edit`, `forget`, `setup`). `lint` also carries the context as a
 * trust gate, but the core lint operation takes no write context.
 */
export const WRITE_TOOL_LEAVES: ReadonlySet<string> = new Set([
	TOOL_NAMES.save,
	TOOL_NAMES.edit,
	TOOL_NAMES.forget,
	TOOL_NAMES.setup,
]);

/**
 * The reserved tool argument of every holocron tool. The strict pre-tool hook
 * overwrites it with the trusted session kind, session id and stored raw
 * inputs; the MCP server refuses any context that does not match the stored
 * session state, so a model-filled value is never trusted.
 */
export const CONTEXT_ARGUMENT = "__holocron_context";

/**
 * The hook match patterns, mirrored verbatim in ai.mistral.vibe/hooks.toml and
 * pinned to this file by the contract tests. `HOOK_MATCH_ALL_TOOLS` is the
 * fnmatch glob of the pre-tool write guard; `HOOK_MATCH_WRITE_TOOLS` is the
 * `re:` regex of the post-tool maintenance hook (save, edit and forget only —
 * setup and lint never trigger a second maintenance run). The post-tool hook
 * is the sole Vibe write-maintenance caller for those writes: the MCP server
 * opts out of automatic scheduling (D2), so a failed, timed-out or undelivered
 * post_tool means no maintenance for that write.
 */
export const HOOK_MATCH_ALL_TOOLS = `${TOOL_GROUP}.*`;
export const HOOK_MATCH_WRITE_TOOLS = `re:${TOOL_GROUP}\\.(save|edit|forget)`;

/** The agent alias of the strict pre-agent hook match (`prompt-capture`): only the main session answers to it; a failed capture skips the turn (strict). */
export const HOOK_MATCH_MAIN_AGENT = "main";

/** The file name of the holocron configuration under PLUGIN_DATA. */
export const CONFIG_FILE_NAME = "holocron.json";

/** The directory of the per-session state files under PLUGIN_DATA. */
export const SESSIONS_DIR_NAME = "sessions";

/** The configuration file path of one plugin data directory. */
export function configPathFor(pluginDataDir: string): string {
	return join(pluginDataDir, CONFIG_FILE_NAME);
}

/** The per-session state directory of one plugin data directory. */
export function sessionsDirFor(pluginDataDir: string): string {
	return join(pluginDataDir, SESSIONS_DIR_NAME);
}

/** The shared rules file injected at the first prompt, relative to PLUGIN_ROOT. */
export const SHARED_RULES_PATH = "rules/holocron.md";

/**
 * The plugin-qualified skill names. Vibe names plugin skills
 * `<plugin-name>:<skill-name>` at runtime (create-plugin skill, Step 3).
 */
export const SKILL_NAMES = {
	holocron: `${PLUGIN_NAME}:holocron`,
	lint: `${PLUGIN_NAME}:holocron-lint`,
} as const;

/**
 * The user-invocable lint command of the lint skill. Vibe 3.2.7 resolves
 * plugin skills only by their qualified name `<plugin>:<skill>`
 * (SKILL_NAMES.lint), so the slash command is the qualified name with a
 * leading slash — the bare skill directory name is not invocable (T6-F5:
 * specification deviation required by the verified Vibe runtime naming
 * contract).
 */
export const LINT_COMMAND = `/${SKILL_NAMES.lint}`;

/**
 * The harness operation names the core injects into its text and messages: the
 * qualified tool names, so the index, the setup instruction and the lint notice
 * name exactly the tools Vibe exposes and the hooks match.
 */
export const VIBE_OPERATIONS: HolocronOperations = {
	save: QUALIFIED_TOOLS.save,
	edit: QUALIFIED_TOOLS.edit,
	forget: QUALIFIED_TOOLS.forget,
	setup: QUALIFIED_TOOLS.setup,
	skill: SKILL_NAMES.holocron,
	lintCommand: LINT_COMMAND,
};
