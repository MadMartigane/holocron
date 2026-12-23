import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	mkdir,
	mkdtemp,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CONTEXT_ARGUMENT,
	HOOK_MATCH_ALL_TOOLS,
	PLUGIN_NAME,
	SHARED_RULES_PATH,
	SKILL_NAME,
	TOOL_NAMES,
	configPathFor,
	findPluginRoot,
	sessionsDirFor,
} from "../../../src/adapters/agy/constants.ts";
import {
	handlePreInvocation,
	handlePreToolUse,
	handleSessionStart,
} from "../../../src/adapters/agy/hooks.ts";
import {
	emptySessionState,
	loadSessionState,
	saveSessionState,
	statePathFor,
} from "../../../src/adapters/agy/state.ts";

describe("agy adapter", () => {
	let pluginDataDir: string;
	let dataDir: string;
	const pluginRoot = findPluginRoot();

	beforeEach(async () => {
		pluginDataDir = await mkdtemp(join(tmpdir(), "holocron-agy-data-"));
		dataDir = await mkdtemp(join(tmpdir(), "holocron-agy-mem-"));
		await writeFile(
			configPathFor(pluginDataDir),
			`${JSON.stringify({ dataDir })}\n`,
			"utf8",
		);
		await writeFile(
			join(dataDir, "KNOWLEDGE.md"),
			"---\nholocron-format: 1\n---\n\n# KNOWLEDGE\n\n## Entries\n",
			"utf8",
		);
	});

	afterEach(async () => {
		delete process.env.HOLOCRON_ALLOW_WRITES;
		await rm(pluginDataDir, { recursive: true, force: true });
		await rm(dataDir, { recursive: true, force: true });
	});

	test("hooks.json matches all five tool names", async () => {
		const raw = await readFile(
			join(pluginRoot, "agy-plugin", "hooks.json"),
			"utf8",
		);
		const parsed = JSON.parse(raw) as {
			holocron: { PreToolUse: Array<{ matcher: string }> };
		};
		const matcher = parsed.holocron.PreToolUse[0]?.matcher;
		expect(matcher).toBe(HOOK_MATCH_ALL_TOOLS);
		const regex = new RegExp(matcher ?? "");
		for (const toolName of Object.values(TOOL_NAMES)) {
			expect(regex.test(toolName)).toBe(true);
			expect(regex.test(`${PLUGIN_NAME}_${toolName}`)).toBe(true);
			expect(regex.test(`plugin_holocron_${toolName}`)).toBe(false);
			expect(regex.test(`evil_${toolName}`)).toBe(false);
		}
		expect(regex.test("call_mcp_tool")).toBe(true);
		expect(regex.test("prefix_call_mcp_tool")).toBe(false);
		expect(regex.test("run_command")).toBe(false);
	});

	test("SessionStart arms startup without clearing captured inputs", async () => {
		await saveSessionState(pluginDataDir, {
			...emptySessionState("conv-1"),
			inputs: ["hello"],
			armed: false,
			captureValid: true,
		});
		const result = await handleSessionStart(
			{ conversationId: "conv-1" },
			{ pluginRoot, pluginDataDir },
		);
		expect(result.output).toEqual({});
		const state = await loadSessionState(pluginDataDir, "conv-1");
		expect(state).toEqual({
			sessionId: "conv-1",
			inputs: ["hello"],
			armed: true,
			captureValid: true,
		});
	});

	test("PreInvocation injects once on invocationNum 0 and skips follow-up calls", async () => {
		const first = await handlePreInvocation(
			{
				conversationId: "conv-2",
				invocationNum: 0,
				lastUserInput: "Bonjour holocron",
			},
			{ pluginRoot, pluginDataDir },
		);
		const steps = first.output.injectSteps as Array<{
			systemMessage: { systemMessage: string };
		}>;
		expect(steps).toHaveLength(1);
		expect(steps[0]?.systemMessage.systemMessage).toContain("# holocron");
		expect(first.output.terminationBehavior).toBe("");
		expect(first.afterOutput).toBeDefined();
		await first.afterOutput?.();

		const midTurn = await handlePreInvocation(
			{
				conversationId: "conv-2",
				invocationNum: 1,
				lastUserInput: "should be ignored",
			},
			{ pluginRoot, pluginDataDir },
		);
		expect(midTurn.output).toEqual({
			injectSteps: [],
			terminationBehavior: "",
		});

		const nextTurn = await handlePreInvocation(
			{
				conversationId: "conv-2",
				invocationNum: 0,
				lastUserInput: "Note que bun est requis",
			},
			{ pluginRoot, pluginDataDir },
		);
		expect(nextTurn.output).toEqual({
			injectSteps: [],
			terminationBehavior: "",
		});

		const state = await loadSessionState(pluginDataDir, "conv-2");
		expect(state?.armed).toBe(false);
		expect(state?.captureValid).toBe(true);
		expect(state?.inputs).toEqual([
			"Bonjour holocron",
			"Note que bun est requis",
		]);
	});

	test("PreToolUse denies missing/invalid state and injects trusted context when valid", async () => {
		const env = { pluginRoot, pluginDataDir };
		const missing = await handlePreToolUse(
			{
				conversationId: "conv-3",
				toolCall: { name: TOOL_NAMES.save, args: {} },
			},
			env,
		);
		expect(missing.decision).toBe("deny");

		await saveSessionState(pluginDataDir, {
			...emptySessionState("conv-3"),
			inputs: ["Note ça : test"],
			armed: false,
			captureValid: true,
		});

		const allowed = await handlePreToolUse(
			{
				conversationId: "conv-3",
				toolCall: { name: TOOL_NAMES.save, args: { quote: "Note ça : test" } },
			},
			env,
		);
		expect(allowed).toEqual({
			decision: "allow",
			overwrite: {
				[CONTEXT_ARGUMENT]: {
					kind: "main",
					sessionId: "conv-3",
					inputs: ["Note ça : test"],
				},
			},
		});

		const pluginQualified = await handlePreToolUse(
			{
				conversationId: "conv-3",
				toolCall: {
					name: `${PLUGIN_NAME}_${TOOL_NAMES.save}`,
					args: { quote: "Note ça : test" },
				},
			},
			env,
		);
		expect(pluginQualified).toEqual(allowed);

		process.env.HOLOCRON_ALLOW_WRITES = "0";
		const disabled = await handlePreToolUse(
			{
				conversationId: "conv-3",
				toolCall: { name: TOOL_NAMES.save, args: {} },
			},
			env,
		);
		expect(disabled.decision).toBe("deny");

		// F3: lint repairs files and rebuilds INDEX.md, so it is a write too
		// and is denied while writes are disabled.
		const lintDenied = await handlePreToolUse(
			{
				conversationId: "conv-3",
				toolCall: { name: TOOL_NAMES.lint, args: {} },
			},
			env,
		);
		expect(lintDenied.decision).toBe("deny");
		expect(lintDenied.reason).toContain("HOLOCRON_ALLOW_WRITES=0");

		delete process.env.HOLOCRON_ALLOW_WRITES;
		const lazyWrapped = await handlePreToolUse(
			{
				conversationId: "conv-3",
				toolCall: {
					name: "call_mcp_tool",
					args: {
						ServerName: "holocron_holocron",
						ToolName: TOOL_NAMES.setup,
						Arguments: { dataDir: "/tmp/mem" },
					},
				},
			},
			env,
		);
		expect(lazyWrapped).toEqual({
			decision: "allow",
			overwrite: {
				Arguments: {
					dataDir: "/tmp/mem",
					[CONTEXT_ARGUMENT]: {
						kind: "main",
						sessionId: "conv-3",
						inputs: ["Note ça : test"],
					},
				},
			},
		});

		const unrelatedLazy = await handlePreToolUse(
			{
				conversationId: "conv-3",
				toolCall: {
					name: "call_mcp_tool",
					args: {
						ServerName: "other-server",
						ToolName: "other_tool",
						Arguments: { foo: "bar" },
					},
				},
			},
			env,
		);
		expect(unrelatedLazy).toEqual({ decision: "allow" });

		const foreignSuffixServer = await handlePreToolUse(
			{
				conversationId: "conv-3",
				toolCall: {
					name: "call_mcp_tool",
					args: {
						ServerName: "evil_holocron",
						ToolName: TOOL_NAMES.save,
						Arguments: {},
					},
				},
			},
			env,
		);
		expect(foreignSuffixServer).toEqual({ decision: "allow" });

		const foreignSuffixDirect = await handlePreToolUse(
			{
				conversationId: "conv-3",
				toolCall: { name: `evil_${TOOL_NAMES.save}`, args: {} },
			},
			env,
		);
		expect(foreignSuffixDirect).toEqual({ decision: "allow" });
	});

	test("PreInvocation asks for setup when PLUGIN_DATA has no config", async () => {
		const emptyDataDir = await mkdtemp(join(tmpdir(), "holocron-agy-empty-"));
		try {
			await mkdir(emptyDataDir, { recursive: true });
			const res = await handlePreInvocation(
				{
					conversationId: "conv-setup",
					invocationNum: 0,
					lastUserInput: "Salut",
				},
				{ pluginRoot, pluginDataDir: emptyDataDir },
			);
			const steps = res.output.injectSteps as Array<{
				systemMessage: { systemMessage: string };
			}>;
			expect(steps[0]?.systemMessage.systemMessage).toContain("holocron_setup");
		} finally {
			await rm(emptyDataDir, { recursive: true, force: true });
		}
	});

	test("state reads stay compatible with a legacy reportedLintCount field and the next write drops it (F4)", async () => {
		// A state file written by an older adapter version still persisted the
		// lint-dedup counter; reads must keep loading it (F4).
		const legacy = {
			sessionId: "conv-legacy",
			inputs: ["legacy prompt"],
			armed: false,
			captureValid: true,
			reportedLintCount: 7,
		};
		await mkdir(sessionsDirFor(pluginDataDir), { recursive: true });
		await writeFile(
			statePathFor(pluginDataDir, "conv-legacy"),
			`${JSON.stringify(legacy, null, 2)}\n`,
			"utf8",
		);
		const loaded = await loadSessionState(pluginDataDir, "conv-legacy");
		expect(loaded).toEqual({
			sessionId: "conv-legacy",
			inputs: ["legacy prompt"],
			armed: false,
			captureValid: true,
		});
		if (loaded === undefined) throw new Error("legacy state did not load");
		// The next write drops the unknown legacy field.
		await saveSessionState(pluginDataDir, { ...loaded, armed: true });
		const raw = await readFile(
			statePathFor(pluginDataDir, "conv-legacy"),
			"utf8",
		);
		expect(raw).not.toContain("reportedLintCount");
		expect(await loadSessionState(pluginDataDir, "conv-legacy")).toEqual({
			sessionId: "conv-legacy",
			inputs: ["legacy prompt"],
			armed: true,
			captureValid: true,
		});
	});

	test("deployed symlink layout: plugins/holocron resolves the parent-relative entry points and plugin files", async () => {
		// Antigravity deploys the plugin as a symlink:
		// <deploy>/plugins/holocron -> <repo>/agy-plugin. The manifests
		// reference the adapter with parent-relative paths
		// (`../src/adapters/agy/...`); the OS resolves the symlink first and
		// only then applies `..`, so those paths must land in the repository.
		// The entry-point paths below are concatenated, never `join`ed, so no
		// lexical normalization can hide that resolution.
		const deployDir = await mkdtemp(join(tmpdir(), "holocron-agy-deploy-"));
		try {
			const pluginsDir = join(deployDir, "plugins");
			await mkdir(pluginsDir, { recursive: true });
			const link = join(pluginsDir, "holocron");
			await symlink(join(pluginRoot, "agy-plugin"), link, "dir");
			const manifest = JSON.parse(
				await readFile(join(link, "plugin.json"), "utf8"),
			) as { name?: string };
			expect(manifest.name).toBe(PLUGIN_NAME);
			// The manifests keep their parent-relative adapter references.
			expect(await readFile(join(link, "mcp_config.json"), "utf8")).toContain(
				"../src/adapters/agy/mcp.ts",
			);
			expect(await readFile(join(link, "hooks.json"), "utf8")).toContain(
				"../src/adapters/agy/hooks.ts",
			);
			// The parent-relative entry points resolve through the symlink into
			// the repository's src tree.
			const repoMcp = join(pluginRoot, "src", "adapters", "agy", "mcp.ts");
			const repoHooks = join(pluginRoot, "src", "adapters", "agy", "hooks.ts");
			expect(await realpath(`${link}/../src/adapters/agy/mcp.ts`)).toBe(
				await realpath(repoMcp),
			);
			expect(await realpath(`${link}/../src/adapters/agy/hooks.ts`)).toBe(
				await realpath(repoHooks),
			);
			expect(await readFile(`${link}/../src/adapters/agy/mcp.ts`, "utf8")).toBe(
				await readFile(repoMcp, "utf8"),
			);
			// rules/ and skills/ resolve through the symlink and agy-plugin's
			// own nested symlinks.
			expect(await realpath(join(link, SHARED_RULES_PATH))).toBe(
				await realpath(join(pluginRoot, SHARED_RULES_PATH)),
			);
			expect(await readFile(join(link, SHARED_RULES_PATH), "utf8")).toContain(
				"# holocron",
			);
			const skillPath = join("skills", SKILL_NAME, "SKILL.md");
			expect(await realpath(join(link, skillPath))).toBe(
				await realpath(join(pluginRoot, skillPath)),
			);
		} finally {
			await rm(deployDir, { recursive: true, force: true });
		}
	});
});
