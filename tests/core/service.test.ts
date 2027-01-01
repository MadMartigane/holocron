import { describe, expect, test } from "bun:test";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, writeConfig } from "../../src/core/config.ts";
import {
	REFUSAL_NOT_MAIN,
	REFUSAL_PROVENANCE,
	setupConfirmationRefusal,
	setupPathRefusal,
	type WriteContext,
} from "../../src/core/provenance.ts";
import { HolocronService, lintNoticeContent } from "../../src/core/service.ts";
import type {
	HolocronOperations,
	ServiceMessage,
} from "../../src/core/session.ts";
import {
	enqueueWrite,
	isDirectory,
	statOrUndefined,
	writeFileAtomic,
} from "../../src/core/storage.ts";
import type { MemoryFile } from "../../src/core/types.ts";
import { withTempMemory } from "../helpers/temp-memory.ts";

// Ported from the reference write/setup/session behaviour (index.ts:1087-1347)
// and the token/format cases (holocron.test.ts:110-120, 209-330). Every
// refusal is asserted to leave the memory bytes unchanged; successful
// operations assert the exact French receipts.

const OPERATIONS: HolocronOperations = {
	save: "holocron_save",
	edit: "holocron_edit",
	forget: "holocron_forget",
	setup: "holocron_setup",
	skill: "skill://holocron",
	lintCommand: "/holocron-lint",
};

const TODAY = "2026-11-25";
const FORMAT = "---\nholocron-format: 1\n---\n";

interface Fixture {
	readonly memoryDir: string;
	readonly configPath: string;
	readonly configDir: string;
	readonly service: HolocronService;
	readonly notifications: ServiceMessage[];
}

function mainContext(
	inputs: readonly string[],
	sessionId = "session-1",
): WriteContext {
	return { kind: "main", sessionId, inputs };
}

/** Runs `run` with an isolated service: temporary memory and config dirs. */
async function withService(
	run: (fixture: Fixture) => Promise<void>,
	options: { readonly autoMaintenance?: boolean } = {},
): Promise<void> {
	await withTempMemory(async (memoryDir) => {
		await withTempMemory(async (configDir) => {
			const configPath = join(configDir, "holocron.json");
			const notifications: ServiceMessage[] = [];
			const service = new HolocronService({
				configPath,
				operations: OPERATIONS,
				notify: (message) => {
					notifications.push(message);
				},
				// A fake home inside the temporary tree for `~` setup tests.
				homeDirectory: configDir,
				autoMaintenance: options.autoMaintenance,
			});
			await run({ memoryDir, configPath, configDir, service, notifications });
		});
	});
}

/** Starts the service with a ready configuration. */
async function startConfigured(
	fixture: Fixture,
	inputs: readonly string[] = [],
): Promise<void> {
	await writeConfig(fixture.configPath, fixture.memoryDir);
	await fixture.service.start(mainContext(inputs), false);
}

/** A queue barrier: runs after every previously enqueued write and maintenance. */
async function barrier(): Promise<void> {
	await enqueueWrite(async () => undefined);
}

const VALID_ENTRY = `### Topic\n- **Decision**: Keep it\n- **Date**: ${TODAY}`;

describe("holocron save", () => {
	test("a valid save writes the entry and returns the exact receipt", async () => {
		await withService(async (fixture) => {
			await startConfigured(fixture, ["sauvegarde ce fait"]);
			const receipt = await fixture.service.save(
				mainContext(["sauvegarde ce fait"]),
				{ quote: "sauvegarde ce fait", file: "KNOWLEDGE", entry: VALID_ENTRY },
			);
			expect(receipt).toBe("holocron · ajouté à KNOWLEDGE.md · Topic");
			const text = await readFile(
				join(fixture.memoryDir, "KNOWLEDGE.md"),
				"utf8",
			);
			expect(text).toContain("holocron-format: 1");
			expect(text).toContain("### Topic");
			await barrier();
		});
	});

	test("a long topic is ellipsized in the receipt", async () => {
		await withService(async (fixture) => {
			await startConfigured(fixture, ["sauvegarde ce fait"]);
			const receipt = await fixture.service.save(
				mainContext(["sauvegarde ce fait"]),
				{
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					entry: `### ${"a".repeat(100)}\n- **Decision**: x\n- **Date**: ${TODAY}`,
				},
			);
			expect(receipt).toBe(
				`holocron · ajouté à KNOWLEDGE.md · ${"a".repeat(80)}…`,
			);
			await barrier();
		});
	});

	test("a TODO save under its section returns the exact receipt", async () => {
		await withService(async (fixture) => {
			await startConfigured(fixture, ["ajoute une tâche"]);
			const receipt = await fixture.service.save(
				mainContext(["ajoute une tâche"]),
				{
					quote: "ajoute une tâche",
					file: "TODO",
					entry: `### A\n- **Date**: ${TODAY}`,
					section: "## Sujets",
				},
			);
			expect(receipt).toBe("holocron · ajouté à TODO.md · A");
			const text = await readFile(join(fixture.memoryDir, "TODO.md"), "utf8");
			expect(text).toContain("## Sujets");
			expect(text).toContain("### A");
			await barrier();
		});
	});

	test("a subagent save is refused without writing", async () => {
		await withService(async (fixture) => {
			await startConfigured(fixture, ["sauvegarde ce fait"]);
			const subagent: WriteContext = {
				kind: "subagent",
				sessionId: "sub-1",
				inputs: ["sauvegarde ce fait"],
			};
			await expect(
				fixture.service.save(subagent, {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					entry: VALID_ENTRY,
				}),
			).rejects.toThrow(REFUSAL_NOT_MAIN);
			expect(
				await statOrUndefined(join(fixture.memoryDir, "KNOWLEDGE.md")),
			).toBeUndefined();
		});
	});

	test("a quote absent from the user inputs is refused without writing", async () => {
		await withService(async (fixture) => {
			await startConfigured(fixture, ["autre chose"]);
			await expect(
				fixture.service.save(mainContext(["autre chose"]), {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					entry: VALID_ENTRY,
				}),
			).rejects.toThrow(REFUSAL_PROVENANCE);
			expect(
				await statOrUndefined(join(fixture.memoryDir, "KNOWLEDGE.md")),
			).toBeUndefined();
		});
	});

	test("a quote shorter than four characters is refused", async () => {
		await withService(async (fixture) => {
			await startConfigured(fixture, ["abc"]);
			await expect(
				fixture.service.save(mainContext(["abc"]), {
					quote: "abc",
					file: "KNOWLEDGE",
					entry: VALID_ENTRY,
				}),
			).rejects.toThrow(REFUSAL_PROVENANCE);
			expect(
				await statOrUndefined(join(fixture.memoryDir, "KNOWLEDGE.md")),
			).toBeUndefined();
		});
	});

	test("a file declaring another format is refused and keeps its bytes", async () => {
		await withService(async (fixture) => {
			const original = "---\nholocron-format: 2\n---\n# KNOWLEDGE\n";
			const path = join(fixture.memoryDir, "KNOWLEDGE.md");
			await writeFile(path, original, "utf8");
			await startConfigured(fixture, ["sauvegarde ce fait"]);
			await expect(
				fixture.service.save(mainContext(["sauvegarde ce fait"]), {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					entry: VALID_ENTRY,
				}),
			).rejects.toThrow('declares holocron-format "2"');
			expect(await readFile(path, "utf8")).toBe(original);
		});
	});

	test("an entry that breaks the format is refused without writing", async () => {
		await withService(async (fixture) => {
			await startConfigured(fixture, ["sauvegarde ce fait"]);
			await expect(
				fixture.service.save(mainContext(["sauvegarde ce fait"]), {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					entry: "### Topic\n- **Decision**: Keep it",
				}),
			).rejects.toThrow('it needs a "- **Date**: YYYY-MM-DD" line');
			expect(
				await statOrUndefined(join(fixture.memoryDir, "KNOWLEDGE.md")),
			).toBeUndefined();
		});
	});

	test("an unknown memory file is refused", async () => {
		await withService(async (fixture) => {
			await startConfigured(fixture, ["sauvegarde ce fait"]);
			await expect(
				fixture.service.save(mainContext(["sauvegarde ce fait"]), {
					quote: "sauvegarde ce fait",
					file: "NOPE" as unknown as MemoryFile,
					entry: VALID_ENTRY,
				}),
			).rejects.toThrow('unknown memory file "NOPE"');
		});
	});

	test("a save without configuration reports the unset problem", async () => {
		await withService(async (fixture) => {
			await fixture.service.start(mainContext([]), false);
			await expect(
				fixture.service.save(mainContext(["sauvegarde ce fait"]), {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					entry: VALID_ENTRY,
				}),
			).rejects.toThrow("no memory directory is configured");
		});
	});
});

describe("holocron edit", () => {
	test("an edit rewrites the entry and returns the exact receipt", async () => {
		await withService(async (fixture) => {
			const todoText = `${FORMAT}# TODO\n\n## Sujets\n\n### A\n- **Date**: ${TODAY}\n`;
			await writeFile(join(fixture.memoryDir, "TODO.md"), todoText, "utf8");
			await startConfigured(fixture, ["modifie ce fait"]);
			const receipt = await fixture.service.edit(
				mainContext(["modifie ce fait"]),
				{
					quote: "modifie ce fait",
					file: "TODO",
					heading: "### A",
					entry: `### A2\n- **Date**: ${TODAY}`,
				},
			);
			expect(receipt).toBe("holocron · remplacé dans TODO.md · A → A2");
			const text = await readFile(join(fixture.memoryDir, "TODO.md"), "utf8");
			expect(text).toContain("### A2");
			expect(text).not.toContain("### A\n");
			await barrier();
		});
	});

	test("an ambiguous heading is refused and keeps the bytes", async () => {
		await withService(async (fixture) => {
			const todoText = `${FORMAT}# TODO\n\n## Sujets\n\n### A\n- **Date**: ${TODAY}\n\n### A\n- **Date**: ${TODAY}\n`;
			const path = join(fixture.memoryDir, "TODO.md");
			await writeFile(path, todoText, "utf8");
			await startConfigured(fixture, ["modifie ce fait"]);
			await expect(
				fixture.service.edit(mainContext(["modifie ce fait"]), {
					quote: "modifie ce fait",
					file: "TODO",
					heading: "### A",
					entry: `### A2\n- **Date**: ${TODAY}`,
				}),
			).rejects.toThrow("have the heading");
			expect(await readFile(path, "utf8")).toBe(todoText);
		});
	});

	test("a missing heading is refused and keeps the bytes", async () => {
		await withService(async (fixture) => {
			const todoText = `${FORMAT}# TODO\n\n## Sujets\n\n### A\n- **Date**: ${TODAY}\n`;
			const path = join(fixture.memoryDir, "TODO.md");
			await writeFile(path, todoText, "utf8");
			await startConfigured(fixture, ["modifie ce fait"]);
			await expect(
				fixture.service.edit(mainContext(["modifie ce fait"]), {
					quote: "modifie ce fait",
					file: "TODO",
					heading: "### Missing",
					entry: `### A2\n- **Date**: ${TODAY}`,
				}),
			).rejects.toThrow('entry "### Missing" not found in TODO.md.');
			expect(await readFile(path, "utf8")).toBe(todoText);
		});
	});

	test("a subagent edit is refused without writing", async () => {
		await withService(async (fixture) => {
			const todoText = `${FORMAT}# TODO\n\n## Sujets\n\n### A\n- **Date**: ${TODAY}\n`;
			const path = join(fixture.memoryDir, "TODO.md");
			await writeFile(path, todoText, "utf8");
			await startConfigured(fixture, ["modifie ce fait"]);
			const subagent: WriteContext = {
				kind: "subagent",
				sessionId: "sub-1",
				inputs: ["modifie ce fait"],
			};
			await expect(
				fixture.service.edit(subagent, {
					quote: "modifie ce fait",
					file: "TODO",
					heading: "### A",
					entry: `### A2\n- **Date**: ${TODAY}`,
				}),
			).rejects.toThrow(REFUSAL_NOT_MAIN);
			expect(await readFile(path, "utf8")).toBe(todoText);
		});
	});
});

describe("holocron forget", () => {
	test("forgetting an entry returns the exact receipt", async () => {
		await withService(async (fixture) => {
			const knowledgeText = `${FORMAT}# KNOWLEDGE\n\n## Entries\n\n### A\n- **Decision**: x\n- **Date**: ${TODAY}\n\n### B\n- **Decision**: y\n- **Date**: ${TODAY}\n`;
			await writeFile(
				join(fixture.memoryDir, "KNOWLEDGE.md"),
				knowledgeText,
				"utf8",
			);
			await startConfigured(fixture, ["oublie ce fait"]);
			const receipt = await fixture.service.forget(
				mainContext(["oublie ce fait"]),
				{ quote: "oublie ce fait", file: "KNOWLEDGE", heading: "### A" },
			);
			expect(receipt).toBe("holocron · supprimé de KNOWLEDGE.md · A");
			const text = await readFile(
				join(fixture.memoryDir, "KNOWLEDGE.md"),
				"utf8",
			);
			expect(text).toContain("### B");
			expect(text).not.toContain("### A\n");
			await barrier();
		});
	});

	test("forgetting a document note returns the exact receipt", async () => {
		await withService(async (fixture) => {
			await mkdir(join(fixture.memoryDir, "notes"), { recursive: true });
			const notePath = join(fixture.memoryDir, "notes", "foo.md");
			await writeFile(notePath, `${FORMAT}# Note\n`, "utf8");
			await startConfigured(fixture, ["oublie cette note"]);
			const receipt = await fixture.service.forget(
				mainContext(["oublie cette note"]),
				{ quote: "oublie cette note", note: "notes/foo.md" },
			);
			expect(receipt).toBe("holocron · supprimé · notes/foo.md");
			expect(await statOrUndefined(notePath)).toBeUndefined();
			await barrier();
		});
	});

	test("a traversal note is refused and changes nothing", async () => {
		await withService(async (fixture) => {
			await startConfigured(fixture, ["oublie cette note"]);
			const before = await readdir(fixture.memoryDir);
			for (const note of [
				"../outside.md",
				"notes/../../outside.md",
				"KNOWLEDGE.md",
				"INDEX.md",
				"holocron.json",
			]) {
				await expect(
					fixture.service.forget(mainContext(["oublie cette note"]), {
						quote: "oublie cette note",
						note,
					}),
				).rejects.toThrow("is not a document note of the memory directory.");
			}
			expect(await readdir(fixture.memoryDir)).toEqual(before);
		});
	});

	test("a missing note is refused", async () => {
		await withService(async (fixture) => {
			await startConfigured(fixture, ["oublie cette note"]);
			await expect(
				fixture.service.forget(mainContext(["oublie cette note"]), {
					quote: "oublie cette note",
					note: "notes/missing.md",
				}),
			).rejects.toThrow('holocron: note "notes/missing.md" not found.');
		});
	});

	test("forget refuses symlinked parent directory and symlinked note file without touching targets", async () => {
		await withService(async (fixture) => {
			await withTempMemory(async (outside) => {
				const outsideDir = join(outside, "dir");
				await mkdir(outsideDir, { recursive: true });
				const dirTarget = join(outsideDir, "secret.md");
				const fileTarget = join(outside, "external.md");
				await writeFile(dirTarget, "keep dir target\n", "utf8");
				await writeFile(fileTarget, "keep file target\n", "utf8");
				await symlink(outsideDir, join(fixture.memoryDir, "linkdir"));
				await symlink(fileTarget, join(fixture.memoryDir, "linkfile.md"));
				await startConfigured(fixture, ["oublie cette note"]);
				await expect(
					fixture.service.forget(mainContext(["oublie cette note"]), {
						quote: "oublie cette note",
						note: "linkdir/secret.md",
					}),
				).rejects.toThrow("is not a document note of the memory directory.");
				await expect(
					fixture.service.forget(mainContext(["oublie cette note"]), {
						quote: "oublie cette note",
						note: "linkfile.md",
					}),
				).rejects.toThrow("is not a document note of the memory directory.");
				expect(await readFile(dirTarget, "utf8")).toBe("keep dir target\n");
				expect(await readFile(fileTarget, "utf8")).toBe("keep file target\n");
			});
		});
	});

	test("an ambiguous forget target is refused", async () => {
		await withService(async (fixture) => {
			await startConfigured(fixture, ["oublie ce fait"]);
			await expect(
				fixture.service.forget(mainContext(["oublie ce fait"]), {
					quote: "oublie ce fait",
					file: "KNOWLEDGE",
					heading: "### A",
					note: "notes/foo.md",
				}),
			).rejects.toThrow(
				"give file and heading to forget an entry, or note to forget a document note.",
			);
		});
	});

	test("a subagent forget is refused without writing", async () => {
		await withService(async (fixture) => {
			const knowledgeText = `${FORMAT}# KNOWLEDGE\n\n## Entries\n\n### A\n- **Decision**: x\n- **Date**: ${TODAY}\n`;
			const path = join(fixture.memoryDir, "KNOWLEDGE.md");
			await writeFile(path, knowledgeText, "utf8");
			await startConfigured(fixture, ["oublie ce fait"]);
			const subagent: WriteContext = {
				kind: "subagent",
				sessionId: "sub-1",
				inputs: ["oublie ce fait"],
			};
			await expect(
				fixture.service.forget(subagent, {
					quote: "oublie ce fait",
					file: "KNOWLEDGE",
					heading: "### A",
				}),
			).rejects.toThrow(REFUSAL_NOT_MAIN);
			expect(await readFile(path, "utf8")).toBe(knowledgeText);
		});
	});
});

describe("holocron setup", () => {
	test("a whole-token absolute path is stored and re-arms the index", async () => {
		await withService(async (fixture) => {
			const newDir = join(fixture.memoryDir, "new-memory");
			const inputs = [`crée le dossier ${newDir}`];
			await fixture.service.start(mainContext(inputs), false);
			const result = await fixture.service.setup(mainContext(inputs), {
				dataDir: newDir,
			});
			expect(result).toEqual({
				status: "configured",
				dataDir: newDir,
				receipt: `holocron · dossier mémoire : ${newDir}`,
			});
			expect(await loadConfig(fixture.configPath)).toEqual({
				dataDir: newDir,
			});
			expect(await isDirectory(newDir)).toBe(true);
			expect((await fixture.service.startupMessage("bonjour"))?.type).toBe(
				"index",
			);
			const receipt = await fixture.service.save(
				mainContext(["sauvegarde ce fait"]),
				{ quote: "sauvegarde ce fait", file: "KNOWLEDGE", entry: VALID_ENTRY },
			);
			expect(receipt).toBe("holocron · ajouté à KNOWLEDGE.md · Topic");
			expect(
				await statOrUndefined(join(newDir, "KNOWLEDGE.md")),
			).not.toBeUndefined();
			await barrier();
		});
	});

	test("a ~ path expands to the injected home directory", async () => {
		await withService(async (fixture) => {
			const inputs = ["utilise ~/memory"];
			await fixture.service.start(mainContext(inputs), false);
			const result = await fixture.service.setup(mainContext(inputs), {
				dataDir: "~/memory",
			});
			expect(result.status).toBe("configured");
			expect(result.dataDir).toBe(join(fixture.configDir, "memory"));
			expect(await isDirectory(result.dataDir)).toBe(true);
		});
	});

	test("a path that is not a whole token is refused without writing", async () => {
		await withService(async (fixture) => {
			const newDir = join(fixture.memoryDir, "new-memory");
			const inputs = [`utilise ${newDir}/sub`];
			await fixture.service.start(mainContext(inputs), false);
			await expect(
				fixture.service.setup(mainContext(inputs), { dataDir: newDir }),
			).rejects.toThrow(setupPathRefusal());
			expect(await loadConfig(fixture.configPath)).toBeNull();
			expect(await statOrUndefined(newDir)).toBeUndefined();
		});
	});

	test("a relative path is refused without writing", async () => {
		await withService(async (fixture) => {
			const inputs = ["utilise relative/path"];
			await fixture.service.start(mainContext(inputs), false);
			await expect(
				fixture.service.setup(mainContext(inputs), {
					dataDir: "relative/path",
				}),
			).rejects.toThrow(
				"holocron: give an absolute path or a path starting with ~.",
			);
			expect(await loadConfig(fixture.configPath)).toBeNull();
		});
	});

	test("a different target warns with before/after paths and writes nothing", async () => {
		await withService(async (fixture) => {
			const newDir = join(fixture.memoryDir, "new-memory");
			const inputs = [`change to ${newDir}`];
			await startConfigured(fixture, inputs);
			const before = await readFile(fixture.configPath, "utf8");
			const result = await fixture.service.setup(mainContext(inputs), {
				dataDir: newDir,
			});
			expect(result).toMatchObject({
				status: "confirmationRequired",
				dataDir: newDir,
				currentDataDir: fixture.memoryDir,
			});
			expect(result.receipt).toContain(fixture.memoryDir);
			expect(result.receipt).toContain(newDir);
			expect(result.receipt).toContain("Rien n’a été écrit");
			expect(result.receipt).toContain("Répondez explicitement");
			expect(await readFile(fixture.configPath, "utf8")).toBe(before);
			expect(await statOrUndefined(newDir)).toBeUndefined();
			expect(fixture.service.config).toEqual({ dataDir: fixture.memoryDir });
		});
	});

	test("a newer explicit affirmation overwrites and adopts the new config", async () => {
		await withService(async (fixture) => {
			const newDir = join(fixture.memoryDir, "new-memory");
			const request = `change to ${newDir}`;
			const initialInputs = ["before", request, "during"];
			await startConfigured(fixture, initialInputs);
			await fixture.service.setup(mainContext(initialInputs), {
				dataDir: newDir,
			});
			// The retained three-input window dropped its oldest entry after exactly
			// one new answer. The path remains in the window.
			const confirmedInputs = [request, "during", "Oui !"];
			const result = await fixture.service.setup(mainContext(confirmedInputs), {
				dataDir: newDir,
				confirm: "Oui !",
			});
			expect(result).toEqual({
				status: "configured",
				dataDir: newDir,
				receipt: `holocron · dossier mémoire : ${newDir}`,
			});
			expect(await loadConfig(fixture.configPath)).toEqual({ dataDir: newDir });
			expect(await isDirectory(newDir)).toBe(true);
			expect((await fixture.service.startupMessage("bonjour"))?.type).toBe(
				"index",
			);
			// Success cleared the pending warning, so replay cannot write again.
			await expect(
				fixture.service.setup(mainContext(confirmedInputs), {
					dataDir: newDir,
					confirm: "Oui !",
				}),
			).rejects.toThrow("no memory directory change");
		});
	});

	test("confirmation succeeds when the warning path leaves the input window", async () => {
		await withService(async (fixture) => {
			const newDir = join(fixture.memoryDir, "new-memory");
			const request = `change to ${newDir}`;
			const warningInputs = [request, "during", "after"];
			await startConfigured(fixture, warningInputs);
			const warning = await fixture.service.setup(mainContext(warningInputs), {
				dataDir: newDir,
			});
			expect(warning.status).toBe("confirmationRequired");
			const confirmedInputs = ["during", "after", "oui"];
			const result = await fixture.service.setup(mainContext(confirmedInputs), {
				dataDir: newDir,
				confirm: "oui",
			});
			expect(result.status).toBe("configured");
			expect(await loadConfig(fixture.configPath)).toEqual({ dataDir: newDir });
		});
	});

	test("original-request replay, refusal text and mismatched confirmation fail", async () => {
		await withService(async (fixture) => {
			const newDir = join(fixture.memoryDir, "new-memory");
			const request = `change to ${newDir}`;
			const initialInputs = [request];
			await startConfigured(fixture, initialInputs);
			await fixture.service.setup(mainContext(initialInputs), {
				dataDir: newDir,
			});
			const before = await readFile(fixture.configPath, "utf8");
			await expect(
				fixture.service.setup(mainContext(initialInputs), {
					dataDir: newDir,
					confirm: request,
				}),
			).rejects.toThrow(setupConfirmationRefusal());
			const refusal = "non, ne touche pas";
			await expect(
				fixture.service.setup(mainContext([...initialInputs, refusal]), {
					dataDir: newDir,
					confirm: refusal,
				}),
			).rejects.toThrow(setupConfirmationRefusal());
			await expect(
				fixture.service.setup(mainContext([...initialInputs, "yes"]), {
					dataDir: newDir,
					confirm: "oui",
				}),
			).rejects.toThrow(setupConfirmationRefusal());
			expect(await readFile(fixture.configPath, "utf8")).toBe(before);
			expect(await statOrUndefined(newDir)).toBeUndefined();
		});
	});

	test("confirmation without a pending warning reports the no-pending instruction first", async () => {
		await withService(async (fixture) => {
			const newDir = join(fixture.memoryDir, "new-memory");
			const inputs = ["no path here", "oui"];
			await startConfigured(fixture, inputs);
			const before = await readFile(fixture.configPath, "utf8");
			await expect(
				fixture.service.setup(mainContext(inputs), {
					dataDir: newDir,
					confirm: "oui",
				}),
			).rejects.toThrow("no memory directory change");
			expect(await readFile(fixture.configPath, "utf8")).toBe(before);
			expect(await statOrUndefined(newDir)).toBeUndefined();
		});
	});

	test("a config changed after the warning makes confirmation stale", async () => {
		await withService(async (fixture) => {
			const newDir = join(fixture.memoryDir, "new-memory");
			const otherDir = join(fixture.memoryDir, "other-memory");
			const inputs = [`change to ${newDir}`];
			await startConfigured(fixture, inputs);
			await fixture.service.setup(mainContext(inputs), { dataDir: newDir });
			await writeConfig(fixture.configPath, otherDir);
			await expect(
				fixture.service.setup(mainContext([...inputs, "oui"]), {
					dataDir: newDir,
					confirm: "oui",
				}),
			).rejects.toThrow("the configuration changed since the warning");
			expect(await loadConfig(fixture.configPath)).toEqual({
				dataDir: otherDir,
			});
			expect(await statOrUndefined(newDir)).toBeUndefined();
		});
	});

	test("an invalid config requires confirmation and preserves its bytes until then", async () => {
		await withService(async (fixture) => {
			const newDir = join(fixture.memoryDir, "new-memory");
			const inputs = [`change to ${newDir}`];
			await writeFile(fixture.configPath, "not json\n", "utf8");
			await fixture.service.start(mainContext(inputs), false);
			const warning = await fixture.service.setup(mainContext(inputs), {
				dataDir: newDir,
			});
			expect(warning).toMatchObject({
				status: "confirmationRequired",
				dataDir: newDir,
				currentDataDir: null,
			});
			expect(warning.receipt).toContain(fixture.configPath);
			expect(warning.receipt).toContain(newDir);
			expect(await readFile(fixture.configPath, "utf8")).toBe("not json\n");
			expect(await statOrUndefined(newDir)).toBeUndefined();
			const result = await fixture.service.setup(
				mainContext([...inputs, "validé"]),
				{ dataDir: newDir, confirm: "validé" },
			);
			expect(result.status).toBe("configured");
			expect(await loadConfig(fixture.configPath)).toEqual({ dataDir: newDir });
		});
	});

	test("same-target setup is idempotent and returns no warning", async () => {
		await withService(async (fixture) => {
			const inputs = [`utilise ${fixture.memoryDir}`];
			await startConfigured(fixture, inputs);
			const before = await readFile(fixture.configPath, "utf8");
			const result = await fixture.service.setup(mainContext(inputs), {
				dataDir: fixture.memoryDir,
			});
			expect(result).toEqual({
				status: "configured",
				dataDir: fixture.memoryDir,
				receipt: `holocron · dossier mémoire : ${fixture.memoryDir}`,
			});
			expect(await readFile(fixture.configPath, "utf8")).toBe(before);
		});
	});

	test("pending warnings are scoped by session and replaced by a newer target", async () => {
		await withService(async (fixture) => {
			const firstDir = join(fixture.memoryDir, "first-memory");
			const secondDir = join(fixture.memoryDir, "second-memory");
			const inputs = [`change ${firstDir} ou ${secondDir}`];
			await startConfigured(fixture, inputs);
			await fixture.service.setup(mainContext(inputs, "session-1"), {
				dataDir: firstDir,
			});
			await expect(
				fixture.service.setup(mainContext([...inputs, "oui"], "session-2"), {
					dataDir: firstDir,
					confirm: "oui",
				}),
			).rejects.toThrow("no memory directory change");
			await fixture.service.setup(mainContext(inputs, "session-1"), {
				dataDir: secondDir,
			});
			await expect(
				fixture.service.setup(mainContext([...inputs, "oui"], "session-1"), {
					dataDir: firstDir,
					confirm: "oui",
				}),
			).rejects.toThrow("no memory directory change");
			const confirmed = await fixture.service.setup(
				mainContext([...inputs, "oui"], "session-1"),
				{ dataDir: secondDir, confirm: "oui" },
			);
			expect(confirmed.status).toBe("configured");
			expect(await loadConfig(fixture.configPath)).toEqual({
				dataDir: secondDir,
			});
		});
	});

	test("starting the same session clears its pending warning", async () => {
		await withService(async (fixture) => {
			const newDir = join(fixture.memoryDir, "new-memory");
			const inputs = [`change to ${newDir}`];
			await startConfigured(fixture, inputs);
			await fixture.service.setup(mainContext(inputs), { dataDir: newDir });
			await fixture.service.start(mainContext(inputs), false);
			await expect(
				fixture.service.setup(mainContext([...inputs, "oui"]), {
					dataDir: newDir,
					confirm: "oui",
				}),
			).rejects.toThrow("no memory directory change");
			expect(await loadConfig(fixture.configPath)).toEqual({
				dataDir: fixture.memoryDir,
			});
		});
	});

	test("confirmation after rearm reports no pending warning when the path aged out", async () => {
		await withService(async (fixture) => {
			const newDir = join(fixture.memoryDir, "new-memory");
			const request = `change to ${newDir}`;
			const warningInputs = [request, "during", "after"];
			await startConfigured(fixture, warningInputs);
			await fixture.service.setup(mainContext(warningInputs), {
				dataDir: newDir,
			});
			const before = await readFile(fixture.configPath, "utf8");
			fixture.service.rearm();
			// The path left the three-input window; no-pending still comes first.
			const confirmedInputs = ["during", "after", "oui"];
			await expect(
				fixture.service.setup(mainContext(confirmedInputs), {
					dataDir: newDir,
					confirm: "oui",
				}),
			).rejects.toThrow("no memory directory change");
			expect(await readFile(fixture.configPath, "utf8")).toBe(before);
			expect(await loadConfig(fixture.configPath)).toEqual({
				dataDir: fixture.memoryDir,
			});
			expect(await statOrUndefined(newDir)).toBeUndefined();
		});
	});

	test("subagents can neither warn nor confirm and write nothing", async () => {
		await withService(async (fixture) => {
			const newDir = join(fixture.memoryDir, "new-memory");
			const inputs = [`change to ${newDir}`];
			await startConfigured(fixture, inputs);
			const subagent: WriteContext = {
				kind: "subagent",
				sessionId: "session-1",
				inputs,
			};
			await expect(
				fixture.service.setup(subagent, { dataDir: newDir }),
			).rejects.toThrow(REFUSAL_NOT_MAIN);
			await fixture.service.setup(mainContext(inputs), { dataDir: newDir });
			await expect(
				fixture.service.setup(
					{ ...subagent, inputs: [...inputs, "oui"] },
					{ dataDir: newDir, confirm: "oui" },
				),
			).rejects.toThrow(REFUSAL_NOT_MAIN);
			expect(await loadConfig(fixture.configPath)).toEqual({
				dataDir: fixture.memoryDir,
			});
			expect(await statOrUndefined(newDir)).toBeUndefined();
		});
	});

	test("concurrent setup cannot overwrite without a fresh confirmation", async () => {
		await withService(async (fixture) => {
			const firstDir = join(fixture.memoryDir, "first-memory");
			const secondDir = join(fixture.memoryDir, "second-memory");
			const inputs = [`utilise ${firstDir} ou ${secondDir}`];
			const initial = await Promise.all([
				fixture.service.setup(mainContext(inputs), { dataDir: firstDir }),
				fixture.service.setup(mainContext(inputs), { dataDir: secondDir }),
			]);
			expect(initial.map((result) => result.status)).toEqual([
				"configured",
				"confirmationRequired",
			]);
			expect(await loadConfig(fixture.configPath)).toEqual({
				dataDir: firstDir,
			});
			const confirmedInputs = [...inputs, "oui"];
			const confirmations = await Promise.allSettled([
				fixture.service.setup(mainContext(confirmedInputs), {
					dataDir: secondDir,
					confirm: "oui",
				}),
				fixture.service.setup(mainContext(confirmedInputs), {
					dataDir: secondDir,
					confirm: "oui",
				}),
			]);
			expect(
				confirmations.filter((result) => result.status === "fulfilled"),
			).toHaveLength(1);
			expect(
				confirmations.filter((result) => result.status === "rejected"),
			).toHaveLength(1);
			expect(await loadConfig(fixture.configPath)).toEqual({
				dataDir: secondDir,
			});
		});
	});
});

describe("holocron post-write maintenance", () => {
	test("maintenance runs through the write queue after a save", async () => {
		await withService(async (fixture) => {
			// A document note without frontmatter: maintenance repairs it (HL1)
			// and rebuilds INDEX.md, observable only after the queued run.
			await writeFile(
				join(fixture.memoryDir, "note.md"),
				"# Note\n\nSome text.\n",
				"utf8",
			);
			await startConfigured(fixture, ["sauvegarde ce fait"]);
			await fixture.service.save(mainContext(["sauvegarde ce fait"]), {
				quote: "sauvegarde ce fait",
				file: "KNOWLEDGE",
				entry: VALID_ENTRY,
			});
			await barrier();
			const note = await readFile(join(fixture.memoryDir, "note.md"), "utf8");
			expect(note).toContain("holocron-format: 1");
			const index = await readFile(join(fixture.memoryDir, "INDEX.md"), "utf8");
			expect(index).toContain("[[note]]");
			// The note still misses its description and type: one notification.
			expect(fixture.notifications.length).toBe(1);
			expect(fixture.notifications[0]?.type).toBe("lint");
			expect(fixture.notifications[0]?.content).toBe(
				`holocron: the lint found 2 problem(s) in ${fixture.memoryDir}. Tell the user in one line to run /holocron-lint.`,
			);
		});
	});

	test("maintenance cannot interleave with a queued write in this process", async () => {
		await withService(async (fixture) => {
			await startConfigured(fixture, ["sauvegarde ce fait"]);
			const knowledgePath = join(fixture.memoryDir, "KNOWLEDGE.md");
			// A custom write enqueued before the save; the yield would let an
			// unserialized writer lose the update.
			const job = enqueueWrite(async () => {
				const text = await readFile(knowledgePath, "utf8").catch(() => "");
				await new Promise((resolve) => setTimeout(resolve, 20));
				await writeFileAtomic(knowledgePath, `${text}\nqueued line\n`);
			});
			const saved = fixture.service.save(mainContext(["sauvegarde ce fait"]), {
				quote: "sauvegarde ce fait",
				file: "KNOWLEDGE",
				entry: `### New topic\n- **Decision**: Keep\n- **Date**: ${TODAY}`,
			});
			await Promise.all([job, saved]);
			await barrier();
			const final = await readFile(knowledgePath, "utf8");
			expect(final).toContain("queued line");
			expect(final).toContain("### New topic");
			const names = await readdir(fixture.memoryDir);
			expect(names.some((name) => name.endsWith(".tmp"))).toBe(false);
		});
	});

	test("a new nonzero problem count is notified once", async () => {
		await withService(async (fixture) => {
			// A persistent HL4 problem: the category is outside the five values.
			await writeFile(
				join(fixture.memoryDir, "KNOWLEDGE.md"),
				`${FORMAT}# KNOWLEDGE\n\n## Entries\n\n### Bad\n- **Decision**: x\n- **Date**: ${TODAY}\n- **Category**: rule\n`,
				"utf8",
			);
			await startConfigured(fixture, ["sauvegarde ce fait"]);
			await fixture.service.save(mainContext(["sauvegarde ce fait"]), {
				quote: "sauvegarde ce fait",
				file: "KNOWLEDGE",
				entry: `### Good\n- **Decision**: y\n- **Date**: ${TODAY}`,
			});
			await barrier();
			expect(fixture.notifications.length).toBe(1);
			expect(fixture.notifications[0]?.content).toBe(
				`holocron: the lint found 1 problem(s) in ${fixture.memoryDir}. Tell the user in one line to run /holocron-lint.`,
			);
			// A second save with the same problem count stays silent.
			await fixture.service.save(mainContext(["sauvegarde un autre fait"]), {
				quote: "sauvegarde un autre fait",
				file: "KNOWLEDGE",
				entry: `### Good2\n- **Decision**: z\n- **Date**: ${TODAY}`,
			});
			await barrier();
			expect(fixture.notifications.length).toBe(1);
		});
	});
	test("autoMaintenance:false disables post-write maintenance for save/edit/forget; explicit lintWithCount still maintains", async () => {
		await withService(
			async (fixture) => {
				// A document note without frontmatter: a maintenance run would
				// repair it (HL1) and rebuild INDEX.md — observable only if a
				// maintenance run happens. A second note for the document-note
				// forget path.
				await writeFile(
					join(fixture.memoryDir, "note.md"),
					"# Note\n\nSome text.\n",
					"utf8",
				);
				await mkdir(join(fixture.memoryDir, "notes"), {
					recursive: true,
				});
				await writeFile(
					join(fixture.memoryDir, "notes", "foo.md"),
					`${FORMAT}# Foo\n`,
					"utf8",
				);
				await startConfigured(fixture, ["sauvegarde ce fait"]);
				const notePath = join(fixture.memoryDir, "note.md");
				const indexPath = join(fixture.memoryDir, "INDEX.md");
				// A queue barrier after each write: with automatic scheduling
				// disabled, no maintenance job was ever queued, so nothing may
				// have run.
				const expectNoMaintenance = async (): Promise<void> => {
					await barrier();
					expect(await readFile(notePath, "utf8")).toBe(
						"# Note\n\nSome text.\n",
					);
					expect(await statOrUndefined(indexPath)).toBeUndefined();
					expect(fixture.notifications).toEqual([]);
				};
				// save: writes, but no automatic maintenance.
				await fixture.service.save(mainContext(["sauvegarde ce fait"]), {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					entry: VALID_ENTRY,
				});
				await expectNoMaintenance();
				// edit: same.
				await fixture.service.edit(mainContext(["sauvegarde ce fait"]), {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					heading: "### Topic",
					entry: `### Topic2\n- **Decision**: Keep it\n- **Date**: ${TODAY}`,
				});
				await expectNoMaintenance();
				// entry forget: same.
				await fixture.service.forget(mainContext(["sauvegarde ce fait"]), {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					heading: "### Topic2",
				});
				await expectNoMaintenance();
				// document-note forget: the note is gone, still no maintenance.
				await fixture.service.forget(mainContext(["sauvegarde ce fait"]), {
					quote: "sauvegarde ce fait",
					note: "notes/foo.md",
				});
				await expectNoMaintenance();
				expect(
					await statOrUndefined(join(fixture.memoryDir, "notes", "foo.md")),
				).toBeUndefined();
				// Explicit lintWithCount still maintains once: the note is
				// repaired, INDEX.md is rebuilt, and the returned count is the
				// count of the report's problems.
				const { report, problemCount } = await fixture.service.lintWithCount();
				expect(problemCount).toBe(2);
				expect(report).toContain("holocron lint:");
				expect(report).toContain("2 need a decision");
				expect(await readFile(notePath, "utf8")).toContain(
					"holocron-format: 1",
				);
				expect(await statOrUndefined(indexPath)).not.toBeUndefined();
			},
			{ autoMaintenance: false },
		);
	});

	test("lintWithCount returns the count without recording the dedup decision", async () => {
		await withService(async (fixture) => {
			// A persistent HL4 problem: the category is outside the five values.
			await writeFile(
				join(fixture.memoryDir, "KNOWLEDGE.md"),
				`${FORMAT}# KNOWLEDGE\n\n## Entries\n\n### Bad\n- **Decision**: x\n- **Date**: ${TODAY}\n- **Category**: rule\n`,
				"utf8",
			);
			await startConfigured(fixture, ["sauvegarde ce fait"]);
			const { report, problemCount } = await fixture.service.lintWithCount();
			expect(problemCount).toBe(1);
			expect(report).toContain("holocron lint:");
			// lintWithCount did not record the decision: the next post-write
			// maintenance with the same count still notifies.
			await fixture.service.save(mainContext(["sauvegarde ce fait"]), {
				quote: "sauvegarde ce fait",
				file: "KNOWLEDGE",
				entry: `### Good\n- **Decision**: y\n- **Date**: ${TODAY}`,
			});
			await barrier();
			expect(fixture.notifications.length).toBe(1);
		});
	});

	test("the lint() wrapper records the dedup decision like before", async () => {
		await withService(async (fixture) => {
			// A persistent HL4 problem: the category is outside the five values.
			await writeFile(
				join(fixture.memoryDir, "KNOWLEDGE.md"),
				`${FORMAT}# KNOWLEDGE\n\n## Entries\n\n### Bad\n- **Decision**: x\n- **Date**: ${TODAY}\n- **Category**: rule\n`,
				"utf8",
			);
			await startConfigured(fixture, ["sauvegarde ce fait"]);
			const report = await fixture.service.lint();
			expect(report).toContain("holocron lint:");
			// lint() recorded the count: the next post-write maintenance with
			// the same count stays silent (the OMP/CLI in-memory dedup).
			await fixture.service.save(mainContext(["sauvegarde ce fait"]), {
				quote: "sauvegarde ce fait",
				file: "KNOWLEDGE",
				entry: `### Good\n- **Decision**: y\n- **Date**: ${TODAY}`,
			});
			await barrier();
			expect(fixture.notifications).toEqual([]);
		});
	});
});

describe("holocron lint and index operations", () => {
	test("lint returns the human report and counts the problems", async () => {
		await withService(async (fixture) => {
			await writeFile(
				join(fixture.memoryDir, "KNOWLEDGE.md"),
				`${FORMAT}# KNOWLEDGE\n\n## Entries\n\n### Bad\n- **Decision**: x\n- **Date**: ${TODAY}\n- **Category**: rule\n`,
				"utf8",
			);
			await writeConfig(fixture.configPath, fixture.memoryDir);
			const report = await fixture.service.lint();
			expect(report).toContain("needs decision:");
			expect(report).toContain("HL4");
			expect(report).toContain(
				"holocron lint: 0 repaired, 1 need a decision, 1 file(s) checked.",
			);
		});
	});

	test("lint reports an unset configuration", async () => {
		await withService(async (fixture) => {
			await expect(fixture.service.lint()).rejects.toThrow(
				"no memory directory is configured",
			);
		});
	});

	test("index builds the index of the configured memory", async () => {
		await withService(async (fixture) => {
			await startConfigured(fixture);
			const index = await fixture.service.index("bonjour #pof");
			expect(index).toContain("# holocron");
			expect(index).toContain(`Directory: ${fixture.memoryDir}`);
		});
	});

	test("index reports an unset configuration", async () => {
		await withService(async (fixture) => {
			await fixture.service.start(mainContext([]), false);
			await expect(fixture.service.index("bonjour")).rejects.toThrow(
				"no memory directory is configured",
			);
		});
	});
});

describe("holocron lint notice template", () => {
	test("the canonical helper pins the full notice for a lint command", () => {
		// T6-F3: the one canonical template of the post-write lint notice,
		// parameterized by the harness's lint command operation name.
		expect(lintNoticeContent(2, "/memory", OPERATIONS.lintCommand)).toBe(
			`holocron: the lint found 2 problem(s) in /memory. Tell the user in one line to run ${OPERATIONS.lintCommand}.`,
		);
	});
});
