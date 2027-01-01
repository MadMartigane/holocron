import { describe, expect, test } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import holocron, {
	type OmpBeforeAgentStartEvent,
	type OmpCommandOptions,
	type OmpCustomMessage,
	type OmpExtensionContext,
	type OmpInputEvent,
	type OmpSessionEntry,
	type OmpToolDefinition,
	type OmpToolResult,
	ompAgentDir,
	ompConfigPath,
} from "../../src/adapters/omp/index.ts";
import { loadConfig, writeConfig } from "../../src/core/config.ts";
import {
	REFUSAL_NOT_MAIN,
	REFUSAL_PROVENANCE,
	setupConfirmationRefusal,
	setupPathRefusal,
} from "../../src/core/provenance.ts";
import {
	FakeContext,
	FakeOmp,
	FakeZodNode,
	barrier,
} from "../helpers/fake-omp.ts";
import { withTempMemory } from "../helpers/temp-memory.ts";

// Adapter contract tests for the drop-in OMP extension (T5). They drive the
// adapter through a fake OMP extension API that records every registration,
// event handler and message (shared with tests/e2e/shared-memory.test.ts via
// tests/helpers/fake-omp.ts, T7-F1), and assert the reference behavior
// (index.ts:1087-1347): tool and command registration with the reference
// schemas and descriptions, input capture, session start/switch/clear/
// compaction, first-prompt injection, agent-start disarm (T4-F1), receipts,
// provenance and main-session enforcement, configuration compatibility, and
// post-write maintenance notification deduplication. All memory semantics are
// asserted through the core; the adapter itself holds no rule implementation.

const TODAY = "2026-11-25";
const FORMAT = "---\nholocron-format: 1\n---\n";
const VALID_ENTRY = `### Topic\n- **Decision**: Keep it\n- **Date**: ${TODAY}`;
/** A KNOWLEDGE.md with one persistent HL4 problem (category outside the five). */
const BAD_KNOWLEDGE = `${FORMAT}# KNOWLEDGE\n\n## Entries\n\n### Bad\n- **Decision**: x\n- **Date**: ${TODAY}\n- **Category**: rule\n`;

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

interface AdapterFixture {
	readonly omp: FakeOmp;
	readonly agentDir: string;
	readonly memoryDir: string;
	readonly configPath: string;
}

/**
 * Loads the adapter against a fake OMP API with `PI_CODING_AGENT_DIR` pointed
 * at a temporary agent directory, so no real OMP configuration is touched.
 */
async function withAdapter(
	run: (fixture: AdapterFixture) => Promise<void>,
): Promise<void> {
	await withTempMemory(async (agentDir) => {
		await withTempMemory(async (memoryDir) => {
			const previous = process.env.PI_CODING_AGENT_DIR;
			process.env.PI_CODING_AGENT_DIR = agentDir;
			try {
				const omp = new FakeOmp();
				holocron(omp);
				await run({
					omp,
					agentDir,
					memoryDir,
					configPath: join(agentDir, "holocron.json"),
				});
			} finally {
				if (previous === undefined) {
					delete process.env.PI_CODING_AGENT_DIR;
				} else {
					process.env.PI_CODING_AGENT_DIR = previous;
				}
			}
		});
	});
}

/** The result of a `before_agent_start` handler. */
interface BeforeAgentStartResult {
	readonly message?: OmpCustomMessage | undefined;
}

/** Emits a session_start event. */
async function startSession(
	omp: FakeOmp,
	ctx: OmpExtensionContext,
): Promise<void> {
	await omp.emit("session_start", { type: "session_start" }, ctx);
}

/** Emits an input event. */
async function typeInput(
	omp: FakeOmp,
	ctx: OmpExtensionContext,
	text: string,
	source: OmpInputEvent["source"] = "interactive",
): Promise<void> {
	const event: OmpInputEvent = { type: "input", text, source };
	await omp.emit("input", event, ctx);
}

/** Emits a before_agent_start event and returns its result. */
async function firstPrompt(
	omp: FakeOmp,
	ctx: OmpExtensionContext,
	prompt: string,
	reason: "prompt" | "revive" = "prompt",
): Promise<BeforeAgentStartResult | undefined> {
	const event: OmpBeforeAgentStartEvent = {
		type: "before_agent_start",
		reason,
		prompt,
	};
	return (await omp.emit("before_agent_start", event, ctx)) as
		| BeforeAgentStartResult
		| undefined;
}

/** Writes the configuration and starts a main session. */
async function configure(
	fixture: AdapterFixture,
	ctx: FakeContext,
): Promise<void> {
	await writeConfig(fixture.configPath, fixture.memoryDir);
	await startSession(fixture.omp, ctx);
}

/** Saves an entry through the registered tool, typing the quote first. */
async function saveEntry(
	omp: FakeOmp,
	ctx: OmpExtensionContext,
	quote: string,
	entry: string = VALID_ENTRY,
): Promise<OmpToolResult> {
	await typeInput(omp, ctx, quote);
	return await omp.callTool(
		"holocron_save",
		{ quote, file: "KNOWLEDGE", entry },
		ctx,
	);
}

function toolOf(omp: FakeOmp, name: string): OmpToolDefinition<unknown> {
	const tool = omp.tools.get(name);
	if (tool === undefined) throw new Error(`tool "${name}" is not registered`);
	return tool;
}

function commandOf(omp: FakeOmp, name: string): OmpCommandOptions {
	const command = omp.commands.get(name);
	if (command === undefined) {
		throw new Error(`command "${name}" is not registered`);
	}
	return command;
}

function schemaOf(tool: OmpToolDefinition<unknown>): FakeZodNode {
	const schema = tool.parameters;
	if (!(schema instanceof FakeZodNode) || schema.kind !== "object") {
		throw new Error(`tool "${tool.name}" has no recorded object schema`);
	}
	return schema;
}

function fieldOf(schema: FakeZodNode, name: string): FakeZodNode {
	const node = schema.shape?.[name];
	if (!(node instanceof FakeZodNode)) {
		throw new Error(`schema has no recorded field "${name}"`);
	}
	return node;
}

// ---------------------------------------------------------------------------
// Tool and command registration
// ---------------------------------------------------------------------------

describe("OMP adapter tool registration", () => {
	test("the four tools are registered with the reference schemas and approval behavior", async () => {
		await withAdapter(async ({ omp }) => {
			expect([...omp.tools.keys()].sort()).toEqual([
				"holocron_edit",
				"holocron_forget",
				"holocron_save",
				"holocron_setup",
			]);

			const save = toolOf(omp, "holocron_save");
			expect(save.label).toBe("holocron");
			expect(save.loadMode).toBe("essential");
			expect(save.approval).toEqual({ tier: "write", policy: "prompt" });
			expect(save.description).toBe(
				"Add one entry to the holocron memory (KNOWLEDGE, TODO or GLOSSARY). Only when the user's own message asks to save it. Read skill://holocron before the first call of a session.",
			);
			const saveSchema = schemaOf(save);
			expect(Object.keys(saveSchema.shape ?? {}).sort()).toEqual([
				"entry",
				"file",
				"quote",
				"section",
			]);
			const quote = fieldOf(saveSchema, "quote");
			expect(quote.kind).toBe("string");
			expect(quote.isOptional).toBe(false);
			expect(quote.description).toBe(
				"Verbatim excerpt of the user's message that asks for the write, request words included.",
			);
			const file = fieldOf(saveSchema, "file");
			expect(file.kind).toBe("enum");
			expect(file.values).toEqual(["KNOWLEDGE", "TODO", "GLOSSARY"]);
			expect(file.description).toBe("The memory file to write.");
			const entry = fieldOf(saveSchema, "entry");
			expect(entry.kind).toBe("string");
			expect(entry.isOptional).toBe(true);
			expect(entry.description).toBe(
				"Markdown to add, in the format of skill://holocron.",
			);
			const section = fieldOf(saveSchema, "section");
			expect(section.kind).toBe("string");
			expect(section.isOptional).toBe(true);
			expect(section.description).toBe(
				"Exact heading line to add under (TODO and GLOSSARY).",
			);

			const edit = toolOf(omp, "holocron_edit");
			expect(edit.label).toBe("holocron");
			expect(edit.loadMode).toBe("essential");
			expect(edit.approval).toEqual({ tier: "write", policy: "prompt" });
			expect(edit.description).toBe(
				"Rewrite one KNOWLEDGE or TODO entry, found by its exact heading line. Only when the user's own message asks to change it. Read skill://holocron before the first call of a session.",
			);
			const editSchema = schemaOf(edit);
			expect(Object.keys(editSchema.shape ?? {}).sort()).toEqual([
				"entry",
				"file",
				"heading",
				"quote",
			]);
			expect(fieldOf(editSchema, "file").values).toEqual(["KNOWLEDGE", "TODO"]);
			expect(fieldOf(editSchema, "heading").description).toBe(
				'Exact heading line of the entry, for example "### Topic".',
			);
			expect(fieldOf(editSchema, "entry").isOptional).toBe(false);

			const forget = toolOf(omp, "holocron_forget");
			expect(forget.label).toBe("holocron");
			expect(forget.loadMode).toBe("essential");
			expect(forget.approval).toEqual({ tier: "write", policy: "prompt" });
			expect(forget.description).toBe(
				"Delete one KNOWLEDGE or TODO entry by its exact heading line, or one document note by its path in the memory directory. Only when the user's own message asks to forget it.",
			);
			const forgetSchema = schemaOf(forget);
			expect(Object.keys(forgetSchema.shape ?? {}).sort()).toEqual([
				"file",
				"heading",
				"note",
				"quote",
			]);
			expect(fieldOf(forgetSchema, "file").isOptional).toBe(true);
			expect(fieldOf(forgetSchema, "heading").isOptional).toBe(true);
			expect(fieldOf(forgetSchema, "note").isOptional).toBe(true);
			expect(fieldOf(forgetSchema, "note").description).toBe(
				"Path of a document note, relative to the memory directory (instead of file and heading).",
			);

			const setup = toolOf(omp, "holocron_setup");
			expect(setup.label).toBe("holocron");
			expect(setup.loadMode).toBe("essential");
			expect(setup.approval).toEqual({ tier: "write", policy: "prompt" });
			expect(setup.description).toBe(
				"Store the holocron memory directory the user typed. Only when holocron asked for it and the user answered with a path. After a before/after warning, show it verbatim and call again with confirm set to the user's latest explicit affirmation; the user does not need to retype the path.",
			);
			const setupSchema = schemaOf(setup);
			expect(Object.keys(setupSchema.shape ?? {})).toEqual([
				"dataDir",
				"confirm",
			]);
			const dataDir = fieldOf(setupSchema, "dataDir");
			expect(dataDir.kind).toBe("string");
			expect(dataDir.isOptional).toBe(false);
			expect(dataDir.description).toBe(
				"The path exactly as the user typed it.",
			);
			const confirm = fieldOf(setupSchema, "confirm");
			expect(confirm.kind).toBe("string");
			expect(confirm.isOptional).toBe(true);
		});
	});

	test("the lint command and the session event handlers are registered", async () => {
		await withAdapter(async ({ omp }) => {
			const command = commandOf(omp, "holocron-lint");
			expect(command.description).toBe(
				"Repair the holocron memory where one correction is certain, rebuild INDEX.md, and list every other problem for a decision.",
			);
			expect([...omp.handlers.keys()].sort()).toEqual([
				"agent_start",
				"before_agent_start",
				"input",
				"session_clear",
				"session_compact",
				"session_shutdown",
				"session_start",
				"session_switch",
			]);
		});
	});
});

// ---------------------------------------------------------------------------
// Configuration compatibility
// ---------------------------------------------------------------------------

describe("OMP adapter configuration compatibility", () => {
	test("PI_CODING_AGENT_DIR selects the agent directory, ~/.omp/agent is the fallback", () => {
		expect(ompAgentDir({ PI_CODING_AGENT_DIR: "/tmp/agent-x" })).toBe(
			"/tmp/agent-x",
		);
		expect(ompAgentDir({})).toBe(join(homedir(), ".omp", "agent"));
		expect(ompConfigPath({ PI_CODING_AGENT_DIR: "/tmp/agent-x" })).toBe(
			"/tmp/agent-x/holocron.json",
		);
		expect(ompConfigPath({})).toBe(
			join(homedir(), ".omp", "agent", "holocron.json"),
		);
	});

	test("the adapter reads holocron.json from PI_CODING_AGENT_DIR", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await configure(fixture, ctx);
			const result = await firstPrompt(fixture.omp, ctx, "bonjour");
			expect(result?.message?.customType).toBe("holocron.index");
			expect(result?.message?.content).toContain(
				`Directory: ${fixture.memoryDir}`,
			);
		});
	});

	test("a configuration outside PI_CODING_AGENT_DIR is not read", async () => {
		await withTempMemory(async (decoyDir) => {
			await withAdapter(async ({ omp }) => {
				await writeConfig(join(decoyDir, "holocron.json"), decoyDir);
				const ctx = new FakeContext();
				await startSession(omp, ctx);
				const result = await firstPrompt(omp, ctx, "bonjour");
				expect(result?.message?.customType).toBe("holocron.setup");
			});
		});
	});

	test("an invalid holocron.json produces the reference notice", async () => {
		await withAdapter(async (fixture) => {
			await writeFile(fixture.configPath, "not json{", "utf8");
			const ctx = new FakeContext();
			await startSession(fixture.omp, ctx);
			const result = await firstPrompt(fixture.omp, ctx, "bonjour");
			expect(result?.message?.customType).toBe("holocron.notice");
			expect(result?.message?.content).toBe(
				`holocron: ${fixture.configPath} is unreadable or has no absolute "dataDir". Tell the user in one line, and write no memory.`,
			);
		});
	});

	test("a missing memory directory produces the reference notice", async () => {
		await withAdapter(async (fixture) => {
			const missing = join(fixture.memoryDir, "no-such-directory");
			await writeConfig(fixture.configPath, missing);
			const ctx = new FakeContext();
			await startSession(fixture.omp, ctx);
			const result = await firstPrompt(fixture.omp, ctx, "bonjour");
			expect(result?.message?.customType).toBe("holocron.notice");
			expect(result?.message?.content).toBe(
				`holocron: the memory directory ${missing} does not exist. Tell the user in one line, and write no memory until it exists.`,
			);
		});
	});
});

// ---------------------------------------------------------------------------
// Startup, rearm and disarm
// ---------------------------------------------------------------------------

describe("OMP adapter startup, rearm and disarm", () => {
	test("the first prompt of an unconfigured session asks for setup", async () => {
		await withAdapter(async ({ omp }) => {
			const ctx = new FakeContext();
			await startSession(omp, ctx);
			const result = await firstPrompt(omp, ctx, "bonjour");
			expect(result?.message?.customType).toBe("holocron.setup");
			expect(result?.message?.content).toContain(
				"call holocron_setup with that path exactly as typed",
			);
			expect(result?.message?.display).toBe(false);
			expect(result?.message?.attribution).toBe("agent");
		});
	});

	test("the first prompt injects the index, and agent_start disarms it", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await configure(fixture, ctx);
			const first = await firstPrompt(fixture.omp, ctx, "bonjour #pof");
			expect(first?.message?.customType).toBe("holocron.index");
			expect(first?.message?.content).toContain("# holocron");
			expect(first?.message?.content).toContain(
				`Directory: ${fixture.memoryDir}`,
			);
			expect(first?.message?.content).toContain("holocron_save");
			// T4-F1: the agent_start event disarms the startup selection once
			// the startup message has been delivered.
			await fixture.omp.emit("agent_start", { type: "agent_start" }, ctx);
			expect(await firstPrompt(fixture.omp, ctx, "encore")).toBeUndefined();
			expect(await firstPrompt(fixture.omp, ctx, "encore")).toBeUndefined();
		});
	});

	test("a subagent prompt and a revive reason stay silent", async () => {
		await withAdapter(async (fixture) => {
			const main = new FakeContext();
			await configure(fixture, main);
			const sub = new FakeContext("sub", "sub-1");
			expect(await firstPrompt(fixture.omp, sub, "bonjour")).toBeUndefined();
			expect(
				await firstPrompt(fixture.omp, main, "bonjour", "revive"),
			).toBeUndefined();
		});
	});

	test("session clear and compaction re-arm the index", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await configure(fixture, ctx);
			await firstPrompt(fixture.omp, ctx, "bonjour");
			await fixture.omp.emit("agent_start", { type: "agent_start" }, ctx);
			expect(await firstPrompt(fixture.omp, ctx, "encore")).toBeUndefined();
			// A session clear re-arms the startup selection.
			await fixture.omp.emit("session_clear", { type: "session_clear" }, ctx);
			expect(
				(await firstPrompt(fixture.omp, ctx, "encore"))?.message?.customType,
			).toBe("holocron.index");
			await fixture.omp.emit("agent_start", { type: "agent_start" }, ctx);
			// A compaction re-arms it the same way.
			await fixture.omp.emit(
				"session_compact",
				{ type: "session_compact" },
				ctx,
			);
			expect(
				(await firstPrompt(fixture.omp, ctx, "encore"))?.message?.customType,
			).toBe("holocron.index");
		});
	});

	test("a session switch reloads the configuration", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await startSession(fixture.omp, ctx);
			expect(
				(await firstPrompt(fixture.omp, ctx, "bonjour"))?.message?.customType,
			).toBe("holocron.setup");
			// The configuration is written meanwhile; a session switch picks it up.
			await writeConfig(fixture.configPath, fixture.memoryDir);
			await fixture.omp.emit(
				"session_switch",
				{ type: "session_switch", reason: "new" },
				ctx,
			);
			expect(
				(await firstPrompt(fixture.omp, ctx, "bonjour"))?.message?.customType,
			).toBe("holocron.index");
		});
	});

	test("an index already in the branch suppresses the startup message", async () => {
		await withAdapter(async (fixture) => {
			const withIndex: OmpSessionEntry[] = [
				{ type: "compaction" },
				{ type: "custom_message", customType: "holocron.index" },
			];
			const ctx = new FakeContext("main", "session-1", withIndex);
			await configure(fixture, ctx);
			expect(await firstPrompt(fixture.omp, ctx, "bonjour")).toBeUndefined();
			// A compaction after the index message re-arms it.
			const compactedAfter: OmpSessionEntry[] = [
				{ type: "custom_message", customType: "holocron.index" },
				{ type: "compaction" },
			];
			const ctx2 = new FakeContext("main", "session-2", compactedAfter);
			await configure(fixture, ctx2);
			expect(
				(await firstPrompt(fixture.omp, ctx2, "bonjour"))?.message?.customType,
			).toBe("holocron.index");
		});
	});
});

// ---------------------------------------------------------------------------
// Input capture and provenance
// ---------------------------------------------------------------------------

describe("OMP adapter input capture and provenance", () => {
	test("only interactive and RPC inputs are captured", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await configure(fixture, ctx);
			// An extension-sourced input is not a user prompt: it is not captured.
			await typeInput(fixture.omp, ctx, "sauvegarde ce fait", "extension");
			await expect(
				fixture.omp.callTool(
					"holocron_save",
					{
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						entry: VALID_ENTRY,
					},
					ctx,
				),
			).rejects.toThrow(REFUSAL_PROVENANCE);
			expect(await readdir(fixture.memoryDir)).toEqual([]);
			// An RPC input is captured like an interactive one.
			await typeInput(fixture.omp, ctx, "note rpc beta", "rpc");
			const result = await fixture.omp.callTool(
				"holocron_save",
				{ quote: "note rpc beta", file: "KNOWLEDGE", entry: VALID_ENTRY },
				ctx,
			);
			expect(result.content).toEqual([
				{ type: "text", text: "holocron · ajouté à KNOWLEDGE.md · Topic" },
			]);
		});
	});

	test("only the last three inputs are retained for provenance", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await configure(fixture, ctx);
			await typeInput(fixture.omp, ctx, "premier message alpha");
			await typeInput(fixture.omp, ctx, "deuxième message");
			await typeInput(fixture.omp, ctx, "troisième message");
			await typeInput(fixture.omp, ctx, "sauvegarde ce fait");
			// The first input has left the three-input window: refused.
			await expect(
				fixture.omp.callTool(
					"holocron_save",
					{
						quote: "premier message alpha",
						file: "KNOWLEDGE",
						entry: VALID_ENTRY,
					},
					ctx,
				),
			).rejects.toThrow(REFUSAL_PROVENANCE);
			// The most recent input is still in the window: accepted.
			const result = await fixture.omp.callTool(
				"holocron_save",
				{
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					entry: VALID_ENTRY,
				},
				ctx,
			);
			expect(result.content[0]?.text).toBe(
				"holocron · ajouté à KNOWLEDGE.md · Topic",
			);
		});
	});

	test("a quote absent from the inputs or too short is refused without writing", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await configure(fixture, ctx);
			await typeInput(fixture.omp, ctx, "sauvegarde ce fait");
			await expect(
				fixture.omp.callTool(
					"holocron_save",
					{
						quote: "une demande inventée",
						file: "KNOWLEDGE",
						entry: VALID_ENTRY,
					},
					ctx,
				),
			).rejects.toThrow(REFUSAL_PROVENANCE);
			// Shorter than four normalized characters: refused even when present.
			await expect(
				fixture.omp.callTool(
					"holocron_save",
					{ quote: "sau", file: "KNOWLEDGE", entry: VALID_ENTRY },
					ctx,
				),
			).rejects.toThrow(REFUSAL_PROVENANCE);
			expect(await readdir(fixture.memoryDir)).toEqual([]);
		});
	});
});

// ---------------------------------------------------------------------------
// Main-session enforcement
// ---------------------------------------------------------------------------

describe("OMP adapter main-session enforcement", () => {
	test("a subagent write is refused without changing the memory", async () => {
		await withAdapter(async (fixture) => {
			const main = new FakeContext();
			await configure(fixture, main);
			await typeInput(fixture.omp, main, "sauvegarde ce fait");
			const sub = new FakeContext("sub", "sub-1");
			await expect(
				fixture.omp.callTool(
					"holocron_save",
					{
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						entry: VALID_ENTRY,
					},
					sub,
				),
			).rejects.toThrow(REFUSAL_NOT_MAIN);
			await expect(
				fixture.omp.callTool(
					"holocron_setup",
					{ dataDir: join(fixture.memoryDir, "new-memory") },
					sub,
				),
			).rejects.toThrow(REFUSAL_NOT_MAIN);
			expect(await readdir(fixture.memoryDir)).toEqual([]);
			// The configuration written by the main session is unchanged: the
			// subagent setup did not write it.
			expect(await loadConfig(fixture.configPath)).toEqual({
				dataDir: fixture.memoryDir,
			});
		});
	});
});

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

describe("OMP adapter setup", () => {
	test("setup stores the directory typed as a whole token", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await startSession(fixture.omp, ctx);
			const newDir = join(fixture.memoryDir, "new-memory");
			await typeInput(fixture.omp, ctx, `crée ${newDir} s'il te plaît`);
			const result = await fixture.omp.callTool(
				"holocron_setup",
				{ dataDir: newDir },
				ctx,
			);
			expect(result.content).toEqual([
				{ type: "text", text: `holocron · dossier mémoire : ${newDir}` },
			]);
			expect(result.details).toEqual({
				status: "configured",
				dataDir: newDir,
			});
			expect(await loadConfig(fixture.configPath)).toEqual({
				dataDir: newDir,
			});
			expect(await readdir(fixture.memoryDir)).toContain("new-memory");
			const sameTarget = await fixture.omp.callTool(
				"holocron_setup",
				{ dataDir: newDir },
				ctx,
			);
			expect(sameTarget.details).toEqual({
				status: "configured",
				dataDir: newDir,
			});
		});
	});

	test("setup warns before overwriting and adopts config only when confirmed", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await configure(fixture, ctx);
			const newDir = join(fixture.memoryDir, "new-memory");
			await typeInput(fixture.omp, ctx, `change to ${newDir}`);
			const warning = await fixture.omp.callTool(
				"holocron_setup",
				{ dataDir: newDir },
				ctx,
			);
			expect(warning.details).toEqual({
				status: "confirmationRequired",
				dataDir: newDir,
			});
			expect(warning.content[0]?.text).toContain(fixture.memoryDir);
			expect(warning.content[0]?.text).toContain(newDir);
			expect(warning.content[0]?.text).toContain("Rien n’a été écrit");
			expect(await loadConfig(fixture.configPath)).toEqual({
				dataDir: fixture.memoryDir,
			});
			await expect(
				fixture.omp.callTool(
					"holocron_setup",
					{ dataDir: newDir, confirm: "oui" },
					ctx,
				),
			).rejects.toThrow(setupConfirmationRefusal());
			expect(await loadConfig(fixture.configPath)).toEqual({
				dataDir: fixture.memoryDir,
			});
			await typeInput(fixture.omp, ctx, "oui");
			const confirmed = await fixture.omp.callTool(
				"holocron_setup",
				{ dataDir: newDir, confirm: "oui" },
				ctx,
			);
			expect(confirmed.content).toEqual([
				{ type: "text", text: `holocron · dossier mémoire : ${newDir}` },
			]);
			expect(confirmed.details).toEqual({
				status: "configured",
				dataDir: newDir,
			});
			expect(await loadConfig(fixture.configPath)).toEqual({ dataDir: newDir });
			await saveEntry(fixture.omp, ctx, "sauvegarde ce fait");
			expect(await readdir(newDir)).toContain("KNOWLEDGE.md");
			expect(await readdir(fixture.memoryDir)).not.toContain("KNOWLEDGE.md");
			await barrier();
		});
	});

	test("setup refuses a path that is not a whole token", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await startSession(fixture.omp, ctx);
			const newDir = join(fixture.memoryDir, "new-memory");
			// The path only appears inside a longer token.
			await typeInput(fixture.omp, ctx, `note: ${newDir}/suite`);
			await expect(
				fixture.omp.callTool("holocron_setup", { dataDir: newDir }, ctx),
			).rejects.toThrow(setupPathRefusal());
			expect(await loadConfig(fixture.configPath)).toBeNull();
		});
	});

	test("setup refuses a relative path", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await startSession(fixture.omp, ctx);
			await typeInput(fixture.omp, ctx, "crée dossier-relative");
			await expect(
				fixture.omp.callTool(
					"holocron_setup",
					{ dataDir: "dossier-relative" },
					ctx,
				),
			).rejects.toThrow(
				"holocron: give an absolute path or a path starting with ~.",
			);
			expect(await loadConfig(fixture.configPath)).toBeNull();
		});
	});
});

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

describe("OMP adapter receipts", () => {
	test("save, edit, forget and setup return the exact reference receipts", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await configure(fixture, ctx);

			const saved = await saveEntry(fixture.omp, ctx, "sauvegarde ce fait");
			expect(saved.content).toEqual([
				{ type: "text", text: "holocron · ajouté à KNOWLEDGE.md · Topic" },
			]);
			expect(saved.details).toEqual({ action: "added" });

			await typeInput(fixture.omp, ctx, "modifie ce fait");
			const edited = await fixture.omp.callTool(
				"holocron_edit",
				{
					quote: "modifie ce fait",
					file: "KNOWLEDGE",
					heading: "### Topic",
					entry: `### Topic2\n- **Decision**: New\n- **Date**: ${TODAY}`,
				},
				ctx,
			);
			expect(edited.content).toEqual([
				{
					type: "text",
					text: "holocron · remplacé dans KNOWLEDGE.md · Topic → Topic2",
				},
			]);
			expect(edited.details).toEqual({ action: "replaced" });

			await typeInput(fixture.omp, ctx, "oublie ce fait");
			const forgotten = await fixture.omp.callTool(
				"holocron_forget",
				{
					quote: "oublie ce fait",
					file: "KNOWLEDGE",
					heading: "### Topic2",
				},
				ctx,
			);
			expect(forgotten.content).toEqual([
				{
					type: "text",
					text: "holocron · supprimé de KNOWLEDGE.md · Topic2",
				},
			]);
			expect(forgotten.details).toEqual({ action: "deleted" });

			// A document note is forgotten by its memory-relative path.
			await writeFile(join(fixture.memoryDir, "Note.md"), "# Note\n", "utf8");
			await typeInput(fixture.omp, ctx, "oublie cette note");
			const noteForgotten = await fixture.omp.callTool(
				"holocron_forget",
				{ quote: "oublie cette note", note: "Note.md" },
				ctx,
			);
			expect(noteForgotten.content).toEqual([
				{ type: "text", text: "holocron · supprimé · Note.md" },
			]);
			expect(await readdir(fixture.memoryDir)).not.toContain("Note.md");
		});
	});
});

// ---------------------------------------------------------------------------
// Command behavior
// ---------------------------------------------------------------------------

describe("OMP adapter command behavior", () => {
	test("/holocron-lint notifies an unset configuration through the UI", async () => {
		await withAdapter(async ({ omp }) => {
			const ctx = new FakeContext();
			await omp.callCommand("holocron-lint", ctx);
			expect(ctx.notifications).toEqual([
				{
					message:
						"holocron: no memory directory is configured. Ask the user for its absolute path, then call holocron_setup.",
					type: "error",
				},
			]);
			expect(omp.sentMessages).toEqual([]);
		});
	});

	test("/holocron-lint notifies an invalid configuration through the UI", async () => {
		await withAdapter(async (fixture) => {
			await writeFile(fixture.configPath, "not json{", "utf8");
			const ctx = new FakeContext();
			await fixture.omp.callCommand("holocron-lint", ctx);
			expect(ctx.notifications).toEqual([
				{
					message: `holocron: ${fixture.configPath} is unreadable or has no absolute "dataDir".`,
					type: "error",
				},
			]);
			expect(fixture.omp.sentMessages).toEqual([]);
		});
	});

	test("/holocron-lint sends the reference report as a displayed lint message", async () => {
		await withAdapter(async (fixture) => {
			await writeFile(
				join(fixture.memoryDir, "KNOWLEDGE.md"),
				BAD_KNOWLEDGE,
				"utf8",
			);
			const ctx = new FakeContext();
			await configure(fixture, ctx);
			await fixture.omp.callCommand("holocron-lint", ctx);
			expect(ctx.notifications).toEqual([]);
			expect(fixture.omp.sentMessages.length).toBe(1);
			const sent = fixture.omp.sentMessages[0];
			expect(sent?.message.customType).toBe("holocron.lint");
			expect(sent?.message.display).toBe(true);
			expect(sent?.message.attribution).toBe("agent");
			expect(sent?.message.content).toContain("needs decision:");
			expect(sent?.message.content).toContain("KNOWLEDGE.md:8 HL4");
			expect(sent?.message.content).toContain(
				"holocron lint: 0 repaired, 1 need a decision, 1 file(s) checked.",
			);
			expect(sent?.options).toBeUndefined();
		});
	});

	test("/holocron-lint rejects an unexpected maintenance failure, like the reference", async () => {
		await withAdapter(async (fixture) => {
			// A directory named INDEX.md makes the INDEX rebuild fail: an
			// unexpected maintenance error, not a configuration problem. The
			// reference handler (index.ts:1337-1345) notifies configuration
			// problems through the UI but leaves any other failure reject the
			// command handler; the T7 correction restores exactly that.
			await mkdir(join(fixture.memoryDir, "INDEX.md"));
			const ctx = new FakeContext();
			await configure(fixture, ctx);
			await expect(
				fixture.omp.callCommand("holocron-lint", ctx),
			).rejects.toThrow("EISDIR");
			// The reference rejects without notifying: no UI notification and
			// no lint message is sent.
			expect(ctx.notifications).toEqual([]);
			expect(fixture.omp.sentMessages).toEqual([]);
		});
	});
});

// ---------------------------------------------------------------------------
// Maintenance notifications
// ---------------------------------------------------------------------------

describe("OMP adapter maintenance notifications", () => {
	test("a new nonzero lint count is delivered once as a nextTurn message", async () => {
		await withAdapter(async (fixture) => {
			await writeFile(
				join(fixture.memoryDir, "KNOWLEDGE.md"),
				BAD_KNOWLEDGE,
				"utf8",
			);
			const ctx = new FakeContext();
			await configure(fixture, ctx);
			await saveEntry(fixture.omp, ctx, "sauvegarde ce fait");
			await barrier();
			expect(fixture.omp.sentMessages.length).toBe(1);
			const sent = fixture.omp.sentMessages[0];
			expect(sent?.message.customType).toBe("holocron.lint");
			expect(sent?.message.display).toBe(false);
			expect(sent?.options?.deliverAs).toBe("nextTurn");
			expect(sent?.message.content).toBe(
				`holocron: the lint found 1 problem(s) in ${fixture.memoryDir}. Tell the user in one line to run /holocron-lint.`,
			);
			// A second save with the same problem count stays silent.
			await saveEntry(
				fixture.omp,
				ctx,
				"sauvegarde un autre fait",
				`### Good\n- **Decision**: y\n- **Date**: ${TODAY}`,
			);
			await barrier();
			expect(fixture.omp.sentMessages.length).toBe(1);
		});
	});

	test("a clean maintenance sends no notification", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await configure(fixture, ctx);
			await saveEntry(fixture.omp, ctx, "sauvegarde ce fait");
			await barrier();
			expect(fixture.omp.sentMessages).toEqual([]);
		});
	});

	test("a maintenance failure after a write is delivered as a lint message", async () => {
		await withAdapter(async (fixture) => {
			// A directory named INDEX.md makes the INDEX rebuild fail: the
			// save itself succeeds, but the queued maintenance rejects.
			await mkdir(join(fixture.memoryDir, "INDEX.md"));
			const ctx = new FakeContext();
			await configure(fixture, ctx);
			const result = await saveEntry(fixture.omp, ctx, "sauvegarde ce fait");
			expect(result.content[0]?.text).toBe(
				"holocron · ajouté à KNOWLEDGE.md · Topic",
			);
			await barrier();
			expect(fixture.omp.sentMessages.length).toBe(1);
			const sent = fixture.omp.sentMessages[0];
			expect(sent?.message.customType).toBe("holocron.lint");
			expect(sent?.options?.deliverAs).toBe("nextTurn");
			expect(sent?.message.content).toContain(
				"holocron: maintenance after the write failed:",
			);
			expect(sent?.message.content).toContain("Tell the user in one line.");
		});
	});

	test("the lint command records the problem count for deduplication", async () => {
		await withAdapter(async (fixture) => {
			const ctx = new FakeContext();
			await configure(fixture, ctx);
			// A clean save: no notification, the recorded count is 0.
			await saveEntry(fixture.omp, ctx, "sauvegarde ce fait");
			await barrier();
			expect(fixture.omp.sentMessages).toEqual([]);
			// The memory now holds one persistent problem.
			await writeFile(
				join(fixture.memoryDir, "KNOWLEDGE.md"),
				BAD_KNOWLEDGE,
				"utf8",
			);
			// The lint command reports it and records the count.
			await fixture.omp.callCommand("holocron-lint", ctx);
			expect(fixture.omp.sentMessages.length).toBe(1);
			expect(fixture.omp.sentMessages[0]?.message.display).toBe(true);
			// A later save with the same count is not notified again.
			await saveEntry(
				fixture.omp,
				ctx,
				"sauvegarde un autre fait",
				`### Good\n- **Decision**: y\n- **Date**: ${TODAY}`,
			);
			await barrier();
			expect(fixture.omp.sentMessages.length).toBe(1);
		});
	});
});

// ---------------------------------------------------------------------------
// Per-session isolation
// ---------------------------------------------------------------------------

describe("OMP adapter per-session isolation", () => {
	test("isolates retained inputs and setup paths by session", async () => {
		await withAdapter(async (fixture) => {
			const a = new FakeContext("main", "session-a");
			const b = new FakeContext("main", "session-b");
			await startSession(fixture.omp, a);
			await startSession(fixture.omp, b);
			const newDir = join(fixture.memoryDir, "memory-a");
			const setupRequest = `crée ${newDir} s'il te plaît`;
			await typeInput(fixture.omp, a, setupRequest);

			await expect(
				fixture.omp.callTool("holocron_setup", { dataDir: newDir }, b),
			).rejects.toThrow(setupPathRefusal());
			expect(await loadConfig(fixture.configPath)).toBeNull();
			await fixture.omp.callTool("holocron_setup", { dataDir: newDir }, a);

			const quoteA = "sauvegarde depuis A";
			await typeInput(fixture.omp, a, quoteA);
			await expect(
				fixture.omp.callTool(
					"holocron_save",
					{ quote: quoteA, file: "KNOWLEDGE", entry: VALID_ENTRY },
					b,
				),
			).rejects.toThrow(REFUSAL_PROVENANCE);
			expect(await readdir(newDir)).toEqual([]);

			for (const input of [
				"message B un",
				"message B deux",
				"message B trois",
				"message B quatre",
			]) {
				await typeInput(fixture.omp, b, input);
			}
			const saved = await fixture.omp.callTool(
				"holocron_save",
				{ quote: quoteA, file: "KNOWLEDGE", entry: VALID_ENTRY },
				a,
			);
			expect(saved.content[0]?.text).toBe(
				"holocron · ajouté à KNOWLEDGE.md · Topic",
			);

			await typeInput(fixture.omp, a, "troisième message A");
			await typeInput(fixture.omp, a, "quatrième message A");
			await expect(
				fixture.omp.callTool("holocron_setup", { dataDir: newDir }, a),
			).rejects.toThrow(setupPathRefusal());
			await barrier();
		});
	});

	test("scopes startup transitions and lint deduplication to their session", async () => {
		await withAdapter(async (fixture) => {
			await writeFile(
				join(fixture.memoryDir, "KNOWLEDGE.md"),
				BAD_KNOWLEDGE,
				"utf8",
			);
			const a = new FakeContext("main", "session-a");
			const b = new FakeContext("main", "session-b");
			await configure(fixture, a);
			await startSession(fixture.omp, b);
			expect(
				(await firstPrompt(fixture.omp, a, "bonjour A"))?.message?.customType,
			).toBe("holocron.index");
			await fixture.omp.emit("agent_start", { type: "agent_start" }, a);
			expect(
				(await firstPrompt(fixture.omp, b, "bonjour B"))?.message?.customType,
			).toBe("holocron.index");
			await fixture.omp.emit("agent_start", { type: "agent_start" }, b);

			await fixture.omp.emit("session_clear", { type: "session_clear" }, a);
			expect(await firstPrompt(fixture.omp, b, "encore B")).toBeUndefined();
			expect(
				(await firstPrompt(fixture.omp, a, "encore A"))?.message?.customType,
			).toBe("holocron.index");
			await fixture.omp.emit("agent_start", { type: "agent_start" }, a);

			const sub = new FakeContext("sub", "session-a");
			await startSession(fixture.omp, sub);
			await typeInput(fixture.omp, sub, "sauvegarde sub");
			await fixture.omp.emit("session_clear", { type: "session_clear" }, sub);
			await fixture.omp.emit("agent_start", { type: "agent_start" }, sub);
			expect(await firstPrompt(fixture.omp, a, "toujours A")).toBeUndefined();
			await expect(
				fixture.omp.callTool(
					"holocron_save",
					{
						quote: "sauvegarde sub",
						file: "KNOWLEDGE",
						entry: VALID_ENTRY,
					},
					sub,
				),
			).rejects.toThrow(REFUSAL_NOT_MAIN);

			await fixture.omp.callCommand("holocron-lint", a);
			expect(fixture.omp.sentMessages.length).toBe(1);
			await startSession(fixture.omp, b);
			await saveEntry(fixture.omp, b, "sauvegarde B");
			await barrier();
			expect(fixture.omp.sentMessages.length).toBe(2);
			expect(fixture.omp.sentMessages[1]?.options?.deliverAs).toBe("nextTurn");

			await startSession(fixture.omp, a);
			await saveEntry(
				fixture.omp,
				a,
				"sauvegarde A",
				`### Good\n- **Decision**: y\n- **Date**: ${TODAY}`,
			);
			await barrier();
			expect(fixture.omp.sentMessages.length).toBe(2);
		});
	});

	test("queues maintenance notifications for their originating session", async () => {
		await withAdapter(async (fixture) => {
			await writeFile(
				join(fixture.memoryDir, "KNOWLEDGE.md"),
				BAD_KNOWLEDGE,
				"utf8",
			);
			const a = new FakeContext("main", "session-a");
			const b = new FakeContext("main", "session-b");
			await configure(fixture, a);
			await startSession(fixture.omp, b);

			await saveEntry(fixture.omp, a, "sauvegarde A");
			await barrier();
			expect(fixture.omp.sentMessages).toEqual([]);
			await startSession(fixture.omp, a);
			expect(fixture.omp.sentMessages.length).toBe(1);
			expect(fixture.omp.sentMessages[0]?.options?.deliverAs).toBe("nextTurn");
			await startSession(fixture.omp, b);
			await startSession(fixture.omp, a);
			expect(fixture.omp.sentMessages.length).toBe(1);
		});
	});

	test("drops notifications after shutdown without unhandled rejection", async () => {
		await withAdapter(async (fixture) => {
			await writeFile(
				join(fixture.memoryDir, "KNOWLEDGE.md"),
				BAD_KNOWLEDGE,
				"utf8",
			);
			const a = new FakeContext("main", "session-a");
			const b = new FakeContext("main", "session-b");
			await configure(fixture, a);
			const originalSend = fixture.omp.sendMessage.bind(fixture.omp);
			let attempts = 0;
			fixture.omp.sendMessage = () => {
				attempts += 1;
				return Promise.reject(new Error("send failed"));
			};

			await saveEntry(fixture.omp, a, "sauvegarde A");
			await barrier();
			await Promise.resolve();
			expect(attempts).toBe(1);
			expect(fixture.omp.sentMessages).toEqual([]);
			fixture.omp.sendMessage = originalSend;
			await startSession(fixture.omp, b);
			expect(fixture.omp.sentMessages).toEqual([]);
			await startSession(fixture.omp, a);
			expect(fixture.omp.sentMessages.length).toBe(1);

			await startSession(fixture.omp, b);
			await typeInput(fixture.omp, b, "sauvegarde B");
			let lateAttempts = 0;
			fixture.omp.sendMessage = () => {
				lateAttempts += 1;
				return Promise.reject(new Error("late send failed"));
			};
			const saving = fixture.omp.callTool(
				"holocron_save",
				{
					quote: "sauvegarde B",
					file: "KNOWLEDGE",
					entry: `### Late\n- **Decision**: z\n- **Date**: ${TODAY}`,
				},
				b,
			);
			await fixture.omp.emit(
				"session_shutdown",
				{ type: "session_shutdown" },
				b,
			);
			await saving;
			await barrier();
			await Promise.resolve();
			expect(lateAttempts).toBe(0);
			fixture.omp.sendMessage = originalSend;
			await startSession(fixture.omp, a);
			await startSession(fixture.omp, b);
			expect(fixture.omp.sentMessages.length).toBe(1);
		});
	});

	test("reloads and rearms when the effective configuration changes", async () => {
		await withAdapter(async (fixture) => {
			await withTempMemory(async (otherDir) => {
				const ctx = new FakeContext("main", "session-a");
				await configure(fixture, ctx);
				const first = await firstPrompt(fixture.omp, ctx, "bonjour");
				expect(first?.message?.content).toContain(
					`Directory: ${fixture.memoryDir}`,
				);
				await fixture.omp.emit("agent_start", { type: "agent_start" }, ctx);
				expect(await firstPrompt(fixture.omp, ctx, "encore")).toBeUndefined();

				await writeConfig(fixture.configPath, otherDir);
				const changed = await firstPrompt(fixture.omp, ctx, "nouvelle config");
				expect(changed?.message?.customType).toBe("holocron.index");
				expect(changed?.message?.content).toContain(`Directory: ${otherDir}`);
				expect(changed?.message?.content).not.toContain(
					`Directory: ${fixture.memoryDir}`,
				);
				await fixture.omp.emit("agent_start", { type: "agent_start" }, ctx);
				await writeConfig(fixture.configPath, otherDir);
				expect(
					await firstPrompt(fixture.omp, ctx, "config équivalente"),
				).toBeUndefined();

				await saveEntry(fixture.omp, ctx, "sauvegarde dans B");
				await barrier();
				expect(await readdir(otherDir)).toContain("KNOWLEDGE.md");
				expect(await readdir(fixture.memoryDir)).not.toContain("KNOWLEDGE.md");
			});
		});
	});

	test("requires explicit prompt approval for all four mutation tools", async () => {
		await withAdapter(async ({ omp }) => {
			for (const name of [
				"holocron_save",
				"holocron_edit",
				"holocron_forget",
				"holocron_setup",
			]) {
				const tool = toolOf(omp, name);
				expect(tool.approval).toEqual({ tier: "write", policy: "prompt" });
				expect(tool.loadMode).toBe("essential");
			}
		});
	});
});
