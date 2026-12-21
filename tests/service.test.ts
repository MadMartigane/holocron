import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	createHolocronService,
	dataDirStatus,
	defaultConfigPath,
	loadConfig,
	REFUSAL_NOT_MAIN,
	REFUSAL_PROVENANCE,
	saveConfig,
	SETUP_INSTRUCTION,
} from "../src/index.ts";
import { createTempDirTracker } from "./helpers.ts";

const TODAY = "2026-11-25";
const { makeTempDir, cleanup } = createTempDirTracker();

afterEach(cleanup);

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
	const saved: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(vars)) {
		saved[key] = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

describe("config resolution precedence", () => {
	test("dataDirOverride > HOLOCRON_DATA_DIR > configPath > HOLOCRON_CONFIG > XDG default", async () => {
		const root = await makeTempDir();
		const xdgDir = join(root, "xdg");
		const xdgConfigPath = join(xdgDir, "holocron", "holocron.json");
		const envConfigPath = join(root, "env-holocron.json");
		const argConfigPath = join(root, "arg-holocron.json");

		const dXdg = join(root, "mem-xdg");
		const dEnvCfg = join(root, "mem-env-cfg");
		const dArgCfg = join(root, "mem-arg-cfg");
		const dEnvDir = join(root, "mem-env-dir");
		const dArgDir = join(root, "mem-arg-dir");

		await saveConfig(dXdg, xdgConfigPath);
		await saveConfig(dEnvCfg, envConfigPath);
		await saveConfig(dArgCfg, argConfigPath);

		await withEnv(
			{ XDG_CONFIG_HOME: xdgDir, HOLOCRON_CONFIG: undefined, HOLOCRON_DATA_DIR: undefined },
			async () => {
				expect(defaultConfigPath()).toBe(xdgConfigPath);
				expect(await loadConfig()).toEqual({ dataDir: dXdg });
			},
		);

		await withEnv(
			{ XDG_CONFIG_HOME: xdgDir, HOLOCRON_CONFIG: envConfigPath, HOLOCRON_DATA_DIR: undefined },
			async () => {
				expect(defaultConfigPath()).toBe(envConfigPath);
				expect(await loadConfig()).toEqual({ dataDir: dEnvCfg });
				expect(await loadConfig(argConfigPath)).toEqual({ dataDir: dArgCfg });
			},
		);

		await withEnv(
			{ XDG_CONFIG_HOME: xdgDir, HOLOCRON_CONFIG: envConfigPath, HOLOCRON_DATA_DIR: dEnvDir },
			async () => {
				expect(await loadConfig(argConfigPath)).toEqual({ dataDir: dEnvDir });
				expect(await loadConfig(argConfigPath, dArgDir)).toEqual({ dataDir: dArgDir });
			},
		);
	});

	test("relative dataDir override is invalid and reports the override source", async () => {
		expect(await loadConfig(undefined, "relative/path")).toBe("invalid");

		const argStatus = await dataDirStatus("invalid", "/tmp/unused.json", "relative/arg");
		expect(argStatus).toEqual({
			problem: "invalid",
			message: 'holocron: --data-dir "relative/arg" must be an absolute path.',
		});

		await withEnv({ HOLOCRON_DATA_DIR: "relative/env" }, async () => {
			const envStatus = await dataDirStatus("invalid", "/tmp/unused.json");
			expect(envStatus).toEqual({
				problem: "invalid",
				message: 'holocron: HOLOCRON_DATA_DIR "relative/env" must be an absolute path.',
			});
		});
	});
});

describe("HolocronService", () => {
	async function setupHarness(configured = true) {
		const root = await makeTempDir();
		const configPath = join(root, "holocron.json");
		const stateDir = join(root, "state");
		const dataDir = join(root, "memory");
		if (configured) {
			await mkdir(dataDir, { recursive: true });
			await saveConfig(dataDir, configPath);
		}
		const service = createHolocronService({ configPath, stateDir });
		return { root, configPath, stateDir, dataDir, service };
	}

	test("setup flow creates directory, saves config, and returns verbatim receipt", async () => {
		const { root, configPath, service } = await setupHarness(false);
		const target = join(root, "new-memory");

		await expect(service.setup(target, { conversationId: "c1" })).rejects.toThrow("must be typed as a whole word");

		await service.provenance.recordUserInput("c1", `store my memory in ${target}.`);
		const receipt = await service.setup(target, { conversationId: "c1" });
		expect(receipt).toBe(`holocron · dossier mémoire : ${target}`);
		expect((await stat(target)).isDirectory()).toBe(true);
		expect(await loadConfig(configPath)).toEqual({ dataDir: target });
	});

	test("save, edit, forget (entry and note) return verbatim French receipts", async () => {
		const { dataDir, service } = await setupHarness(true);
		await service.provenance.recordUserInput("c1", "note this decision about caching please");

		const saveReceipt = await service.save(
			{
				quote: "note this decision",
				file: "KNOWLEDGE",
				entry: `### Caching strategy\n- **Scope**: core\n- **Decision**: Use in-memory LRU\n- **Date**: ${TODAY}`,
			},
			{ conversationId: "c1" },
		);
		expect(saveReceipt).toBe("holocron · ajouté à KNOWLEDGE.md · Caching strategy");

		const editReceipt = await service.edit(
			{
				quote: "decision about caching",
				file: "KNOWLEDGE",
				heading: "### Caching strategy",
				entry: `### Caching strategy v2\n- **Scope**: core\n- **Decision**: Use Redis\n- **Date**: ${TODAY}`,
			},
			{ conversationId: "c1" },
		);
		expect(editReceipt).toBe("holocron · remplacé dans KNOWLEDGE.md · Caching strategy → Caching strategy v2");

		const forgetEntryReceipt = await service.forget(
			{ quote: "about caching please", file: "KNOWLEDGE", heading: "### Caching strategy v2" },
			{ conversationId: "c1" },
		);
		expect(forgetEntryReceipt).toBe("holocron · supprimé de KNOWLEDGE.md · Caching strategy v2");

		const notePath = join(dataDir, "RFC_Cache.md");
		await writeFile(notePath, "---\nholocron-format: 1\ntype: proposal\ndescription: Cache RFC\n---\n", "utf8");
		const forgetNoteReceipt = await service.forget(
			{ quote: "note this decision", note: "RFC_Cache.md" },
			{ conversationId: "c1" },
		);
		expect(forgetNoteReceipt).toBe("holocron · supprimé · RFC_Cache.md");
		await expect(stat(notePath)).rejects.toThrow();
	});

	test("refusals: missing provenance, short quote, subagent, traversal, missing note, invalid config", async () => {
		const { root, configPath, dataDir, service } = await setupHarness(true);

		// Missing provenance
		await expect(
			service.save(
				{ quote: "missing quote", file: "TODO", section: "## Sujets", entry: `### A\n- **Date**: ${TODAY}` },
				{ conversationId: "c1" },
			),
		).rejects.toThrow(REFUSAL_PROVENANCE);

		// Short quote
		await service.provenance.recordUserInput("c1", "abc note this");
		await expect(
			service.save(
				{ quote: "abc", file: "TODO", section: "## Sujets", entry: `### A\n- **Date**: ${TODAY}` },
				{ conversationId: "c1" },
			),
		).rejects.toThrow(REFUSAL_PROVENANCE);

		// Subagent refusal
		await expect(
			service.save(
				{ quote: "note this", file: "TODO", section: "## Sujets", entry: `### A\n- **Date**: ${TODAY}` },
				{ conversationId: "c1", sessionKind: "subagent" },
			),
		).rejects.toThrow(REFUSAL_NOT_MAIN);

		// Path traversal refusal
		await writeFile(join(root, "secret.md"), "top secret\n", "utf8");
		await expect(
			service.forget({ quote: "note this", note: "../secret.md" }, { conversationId: "c1" }),
		).rejects.toThrow("is not a document note of the memory directory");

		// Directory symlink escape refusal
		const outsideDir = join(root, "outside");
		await mkdir(outsideDir, { recursive: true });
		const outsideNote = join(outsideDir, "victim.md");
		await writeFile(outsideNote, "do not delete\n", "utf8");
		await symlink(outsideDir, join(dataDir, "notes"));
		await expect(
			service.forget({ quote: "note this", note: "notes/victim.md" }, { conversationId: "c1" }),
		).rejects.toThrow("resolves outside the memory directory");
		expect(await readFile(outsideNote, "utf8")).toBe("do not delete\n");

		// Nonexistent note
		await expect(
			service.forget({ quote: "note this", note: "does-not-exist.md" }, { conversationId: "c1" }),
		).rejects.toThrow('note "does-not-exist.md" not found.');

		// Invalid config
		await writeFile(configPath, "{broken", "utf8");
		await expect(
			service.save(
				{ quote: "note this", file: "TODO", section: "## Sujets", entry: `### A\n- **Date**: ${TODAY}` },
				{ conversationId: "c1" },
			),
		).rejects.toThrow(`holocron: ${configPath} is unreadable or has no absolute "dataDir".`);

		// Unused variable check
		expect(dataDir.length).toBeGreaterThan(0);
	});

	test("post-write maintain rebuilds INDEX.md and records pendingLintNotice when problems exist", async () => {
		const { dataDir, service } = await setupHarness(true);
		await writeFile(join(dataDir, "BadNote.md"), "---\nholocron-format: 1\n---\n\nSee [[Missing]].\n", "utf8");
		await service.provenance.recordUserInput("c1", "save this knowledge entry");

		await service.save(
			{
				quote: "save this knowledge",
				file: "KNOWLEDGE",
				entry: `### Indexed item\n- **Scope**: app\n- **Decision**: Keep index fresh\n- **Date**: ${TODAY}`,
			},
			{ conversationId: "c1" },
		);

		const indexText = await readFile(join(dataDir, "INDEX.md"), "utf8");
		expect(indexText).toContain("- [[BadNote]] — (no description)");

		const pending = await service.provenance.consumePendingLintNotice();
		expect(pending).toContain("holocron: the lint found");
		expect(pending).toContain("holocron_lint");
	});

	test("nextStartupNotice delivers setup once, then notice once, then index once, then lint once", async () => {
		// Unconfigured -> setup once
		const unconfigured = await setupHarness(false);
		expect(await unconfigured.service.nextStartupNotice("s1", "hello")).toEqual({
			kind: "setup",
			content: SETUP_INSTRUCTION,
		});
		expect(await unconfigured.service.nextStartupNotice("s1", "hello")).toBeUndefined();

		// Invalid config -> notice once
		const invalid = await setupHarness(false);
		await writeFile(invalid.configPath, "{bad", "utf8");
		const invalidNotice = await invalid.service.nextStartupNotice("s2", "hello");
		expect(invalidNotice?.kind).toBe("notice");
		expect(invalidNotice?.content).toContain("Tell the user in one line, and write no memory.");
		expect(await invalid.service.nextStartupNotice("s2", "hello")).toBeUndefined();

		// Configured -> index once, then pending lint notice once
		const configured = await setupHarness(true);
		await writeFile(
			join(configured.dataDir, "KNOWLEDGE.md"),
			`---\nholocron-format: 1\n---\n\n# KNOWLEDGE\n\n## Entries\n\n### Pof rule\n- **Scope**: pof\n- **Decision**: Check lint\n- **Date**: ${TODAY}\n`,
			"utf8",
		);
		const indexNotice = await configured.service.nextStartupNotice("s3", "work on #pof");
		expect(indexNotice?.kind).toBe("index");
		expect(indexNotice?.content).toContain("Current scope: pof");
		expect(await configured.service.nextStartupNotice("s3", "work on #pof")).toBeUndefined();

		await configured.service.provenance.recordLintCount(1, configured.dataDir);
		const lintNotice = await configured.service.nextStartupNotice("s3", "next turn");
		expect(lintNotice?.kind).toBe("lint");
		expect(lintNotice?.content).toContain("1 problem(s)");
		expect(await configured.service.nextStartupNotice("s3", "another turn")).toBeUndefined();
	});
});
