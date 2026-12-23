import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { existsSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeConfig } from "../../../src/core/config.ts";
import * as maintenance from "../../../src/core/maintenance.ts";
import { setupInstruction } from "../../../src/core/session.ts";
import * as storage from "../../../src/core/storage.ts";
import {
	CONTEXT_ARGUMENT,
	configPathFor,
	QUALIFIED_TOOLS,
	TOOL_NAMES,
	VIBE_OPERATIONS,
} from "../../../src/adapters/vibe/constants.ts";
import {
	COMPACTION_CHECKPOINT_PREFIX,
	handlePostTool,
	handlePreAgent,
	handlePreTool,
	handleSessionStart,
	type HookEnv,
	type VibeHookPayload,
} from "../../../src/adapters/vibe/hooks.ts";
import { createHolocronServer } from "../../../src/adapters/vibe/mcp.ts";
import {
	loadSessionState,
	saveSessionState,
	statePathFor,
} from "../../../src/adapters/vibe/state.ts";
import {
	type MemoryTreeEntry,
	snapshotMemoryTree,
} from "../../helpers/snapshot.ts";
import {
	cleanupTempMemories,
	withTempMemory,
} from "../../helpers/temp-memory.ts";

afterAll(cleanupTempMemories);

const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

// Hook contract tests of the Vibe adapter, against the verified local Vibe
// 3.2.7 payload and output shapes (vibe/app_server/_hook_runner.py and
// mistralai_vibe_local_harness/vibe/_hook_runner.py): the payload arrives as one
// JSON object on stdin, the answer as one JSON object on stdout.

const TODAY = "2026-11-25";
const RULES_FIXTURE = [
	"---",
	"description: fixture rules",
	"alwaysApply: true",
	"---",
	"",
	"# holocron",
	"",
	"- fixture rule one",
].join("\n");

interface Fixture {
	readonly env: HookEnv;
	readonly pluginRoot: string;
	readonly pluginDataDir: string;
	readonly memoryDir: string;
}

/** An isolated plugin root (with the shared rules fixture) and data directory. */
async function withFixture(
	run: (fixture: Fixture) => Promise<void>,
	options: { readonly configure?: boolean; readonly problems?: boolean } = {},
): Promise<void> {
	await withTempMemory(async (pluginRoot) => {
		await withTempMemory(async (pluginDataDir) => {
			await withTempMemory(async (memoryDir) => {
				await mkdir(join(pluginRoot, "rules"), { recursive: true });
				await writeFile(
					join(pluginRoot, "rules", "holocron.md"),
					RULES_FIXTURE,
					"utf8",
				);
				if (options.configure ?? true) {
					await writeConfig(configPathFor(pluginDataDir), memoryDir);
				}
				if (options.problems) {
					await writeFile(
						join(memoryDir, "note.md"),
						[
							"---",
							"holocron-format: 1",
							"---",
							"",
							"# Note",
							"",
							"Some text.",
						].join("\n"),
						"utf8",
					);
				}
				await run({
					env: { pluginRoot, pluginDataDir },
					pluginRoot,
					pluginDataDir,
					memoryDir,
				});
			});
		});
	});
}

/** A configured memory with one entry per scope, for scope selection tests. */
async function withScopedMemory(
	run: (fixture: Fixture) => Promise<void>,
): Promise<void> {
	await withFixture(async (fixture) => {
		await writeFile(
			join(fixture.memoryDir, "KNOWLEDGE.md"),
			[
				"# KNOWLEDGE",
				"",
				"## Entries",
				"",
				"### Wp rule",
				"- **Scope**: wp",
				"- **Decision**: Wp decision",
				`- **Date**: ${TODAY}`,
				"",
				"### Pof rule",
				"- **Scope**: pof",
				"- **Decision**: Pof decision",
				`- **Date**: ${TODAY}`,
				"",
			].join("\n"),
			"utf8",
		);
		await run(fixture);
	});
}

/** A fake Vibe session storage root with a durable journal (T6-F2 fixtures). */
async function withTranscript(
	run: (transcriptPath: string) => Promise<void>,
	journalFiles: Record<string, string> = {},
): Promise<void> {
	await withTempMemory(async (transcriptPath) => {
		const journalDir = join(transcriptPath, "journal");
		await mkdir(journalDir, { recursive: true });
		for (const [name, content] of Object.entries(journalFiles)) {
			await writeFile(join(journalDir, name), content, "utf8");
		}
		await run(transcriptPath);
	});
}

/**
 * One journal record of the verified local Vibe 3.2.7 shape: a
 * `projection_delta` envelope wrapping history entries
 * (`payload.delta[].entry`; see the real records under
 * ~/.vibe/logs/session/unified in each session's journal directory).
 */
function projectionDeltaLine(entries: Record<string, unknown>[]): string {
	return JSON.stringify({
		type: "projection_delta",
		sequence: 1,
		payload: {
			watermark: 1,
			delta: entries.map((entry) => ({ entry })),
		},
	});
}

/**
 * A compaction checkpoint entry as projected by Vibe 3.2.7 (`_projection.py`):
 * id `checkpoint-compaction-<compaction id>`, `kind` "compaction", terminal
 * `generationStatus` "completed"; `details.trigger` is "automatic" or "manual".
 */
function compactionEntry(
	id: string,
	status: "in_progress" | "completed",
	trigger: "automatic" | "manual" = "automatic",
): Record<string, unknown> {
	return {
		type: "checkpoint",
		id,
		kind: "compaction",
		generationStatus: status,
		message:
			status === "completed" ? "Context compacted" : "Compacting context",
		details: { trigger, attempt: 1 },
	};
}

function sessionStart(sessionId: string, source = "startup"): VibeHookPayload {
	return {
		hook_event_name: "session_start",
		session_id: sessionId,
		source,
		agent_name: "default",
	};
}

function userPrompt(
	sessionId: string,
	prompt: string,
	transcriptPath?: string,
): VibeHookPayload {
	return {
		hook_event_name: "pre_agent",
		session_id: sessionId,
		input_kind: "user",
		prompt,
		agent_name: "default",
		turn_id: "turn-1",
		...(transcriptPath !== undefined
			? { transcript_path: transcriptPath }
			: {}),
	};
}

function preToolPayload(
	sessionId: string,
	toolName: string,
	toolInput: Record<string, unknown>,
): VibeHookPayload {
	return {
		hook_event_name: "pre_tool",
		session_id: sessionId,
		tool_name: toolName,
		tool_call_id: "call-1",
		tool_input: toolInput,
	};
}

function postToolPayload(
	sessionId: string,
	toolName: string,
	status: "success" | "failure",
): VibeHookPayload {
	return {
		hook_event_name: "post_tool",
		session_id: sessionId,
		tool_name: toolName,
		tool_call_id: "call-1",
		tool_input: {},
		tool_status: status,
	};
}

/** The additional_context a hook output carries, or undefined. */
function additionalContext(
	output: Record<string, unknown> | undefined,
): string | undefined {
	const hookOutput = output?.hook_specific_output as
		| Record<string, unknown>
		| undefined;
	const context = hookOutput?.additional_context;
	return typeof context === "string" ? context : undefined;
}

/** The first text block of an MCP tool result. */
function textOf(result: unknown): string {
	const content = (result as { content?: { type: string; text?: string }[] })
		.content;
	return content?.[0]?.text ?? "";
}

describe("holocron vibe pre_agent: first-prompt-only injection", () => {
	test("the first prompt injects the shared rules and the index, then disarms", async () => {
		await withScopedMemory(async (fixture) => {
			await handleSessionStart(sessionStart("s1"), fixture.env);
			const first = await handlePreAgent(
				userPrompt("s1", "bonjour #wp"),
				fixture.env,
			);
			const context = additionalContext(first.output);
			expect(context).toBeDefined();
			// The shared rules, frontmatter stripped, then the core startup output.
			expect(context).toContain("# holocron\n\n- fixture rule one");
			expect(context).not.toContain("alwaysApply");
			expect(context).toContain("# holocron\nDirectory:");
			// Scope selection: the first known #tag of the prompt.
			expect(context).toContain("Current scope: wp");
			// The index names the qualified tools, so the text cannot drift.
			expect(context).toContain(QUALIFIED_TOOLS.save);
			expect(context).toContain(QUALIFIED_TOOLS.edit);
			expect(context).toContain(QUALIFIED_TOOLS.forget);
			// The prompt is captured and the disarm is owed after delivery.
			const state = await loadSessionState(fixture.pluginDataDir, "s1");
			expect(state?.inputs).toEqual(["bonjour #wp"]);
			expect(state?.armed).toBe(true);
			expect(first.afterOutput).toBeDefined();
			await first.afterOutput?.();
			expect((await loadSessionState(fixture.pluginDataDir, "s1"))?.armed).toBe(
				false,
			);
			// The second prompt is captured but injects nothing.
			const second = await handlePreAgent(
				userPrompt("s1", "deuxieme message"),
				fixture.env,
			);
			expect(second.output).toBeUndefined();
			expect(second.afterOutput).toBeUndefined();
			expect(
				(await loadSessionState(fixture.pluginDataDir, "s1"))?.inputs,
			).toEqual(["bonjour #wp", "deuxieme message"]);
		});
	});

	test("a new session id arms fresh even without a session_start hook", async () => {
		await withScopedMemory(async (fixture) => {
			const result = await handlePreAgent(
				userPrompt("s-new", "bonjour"),
				fixture.env,
			);
			expect(additionalContext(result.output)).toContain("Current scope: none");
			expect(
				(await loadSessionState(fixture.pluginDataDir, "s-new"))?.armed,
			).toBe(true);
			await result.afterOutput?.();
			expect(
				(await loadSessionState(fixture.pluginDataDir, "s-new"))?.armed,
			).toBe(false);
		});
	});

	test("a session start source re-arms: clear, resume and fork inject again", async () => {
		await withScopedMemory(async (fixture) => {
			await saveSessionState(fixture.pluginDataDir, {
				sessionId: "s1",
				inputs: ["saved prompt"],
				armed: false,
				lastCompactionEntryId: null,
				captureValid: true,
				reportedLintCount: 0,
			});
			for (const source of ["clear", "resume", "fork"]) {
				await handleSessionStart(sessionStart("s1", source), fixture.env);
				const armedState = await loadSessionState(fixture.pluginDataDir, "s1");
				expect(armedState?.armed).toBe(true);
				expect(armedState?.captureValid).toBe(true);
				const result = await handlePreAgent(
					userPrompt("s1", `prompt after ${source}`),
					fixture.env,
				);
				expect(additionalContext(result.output)).toContain("# holocron");
				await result.afterOutput?.();
			}
		});
	});

	test("a session-id change re-arms: the new session injects on its first prompt", async () => {
		await withScopedMemory(async (fixture) => {
			await handleSessionStart(sessionStart("s1"), fixture.env);
			const first = await handlePreAgent(
				userPrompt("s1", "bonjour"),
				fixture.env,
			);
			await first.afterOutput?.();
			// A different session id has no state: it arms fresh and injects.
			const other = await handlePreAgent(
				userPrompt("s2", "autre"),
				fixture.env,
			);
			expect(additionalContext(other.output)).toContain("# holocron");
			expect(
				(await loadSessionState(fixture.pluginDataDir, "s2"))?.inputs,
			).toEqual(["autre"]);
		});
	});

	test("hook-injected context is never captured as a user prompt", async () => {
		await withScopedMemory(async (fixture) => {
			await saveSessionState(fixture.pluginDataDir, {
				sessionId: "s1",
				inputs: ["existing quote"],
				armed: false,
				lastCompactionEntryId: null,
				captureValid: true,
				reportedLintCount: 0,
			});
			await handleSessionStart(sessionStart("s1"), fixture.env);
			const before = await loadSessionState(fixture.pluginDataDir, "s1");
			const result = await handlePreAgent(
				{
					hook_event_name: "pre_agent",
					session_id: "s1",
					input_kind: "context",
					prompt: "",
					context: "injected context that must not become a prompt",
				},
				fixture.env,
			);
			expect(result.output).toBeUndefined();
			expect(result.afterOutput).toBeUndefined();
			const after = await loadSessionState(fixture.pluginDataDir, "s1");
			expect(after?.inputs).toEqual(before?.inputs);
			expect(after?.armed).toBe(before?.armed);
			expect(after?.captureValid).toBe(true);
		});
	});

	test("an empty string user prompt preserves inputs and captureValid", async () => {
		await withScopedMemory(async (fixture) => {
			await saveSessionState(fixture.pluginDataDir, {
				sessionId: "s1",
				inputs: ["previous quote"],
				armed: false,
				lastCompactionEntryId: null,
				captureValid: true,
				reportedLintCount: 0,
			});
			const result = await handlePreAgent(userPrompt("s1", "   "), fixture.env);
			expect(result.output).toBeUndefined();
			expect(result.afterOutput).toBeUndefined();
			const after = await loadSessionState(fixture.pluginDataDir, "s1");
			expect(after?.inputs).toEqual(["previous quote"]);
			expect(after?.captureValid).toBe(true);
		});
	});

	test("a missing or non-string prompt on input_kind user fails closed and invalidates captureValid", async () => {
		await withScopedMemory(async (fixture) => {
			for (const badPrompt of [undefined, null, 42, { text: "nope" }]) {
				await saveSessionState(fixture.pluginDataDir, {
					sessionId: "s1",
					inputs: ["old quote"],
					armed: false,
					lastCompactionEntryId: null,
					captureValid: true,
					reportedLintCount: 0,
				});
				await expect(
					handlePreAgent(
						{
							hook_event_name: "pre_agent",
							session_id: "s1",
							input_kind: "user",
							prompt: badPrompt,
						},
						fixture.env,
					),
				).rejects.toThrow("holocron hook: payload prompt must be a string.");
				const after = await loadSessionState(fixture.pluginDataDir, "s1");
				expect(after?.captureValid).toBe(false);
				expect(after?.inputs).toEqual(["old quote"]);
			}
		});
	});

	test("only the last three raw prompts are retained", async () => {
		await withScopedMemory(async (fixture) => {
			await handleSessionStart(sessionStart("s1"), fixture.env);
			for (const prompt of ["p1", "p2", "p3", "p4"]) {
				const result = await handlePreAgent(
					userPrompt("s1", prompt),
					fixture.env,
				);
				await result.afterOutput?.();
			}
			expect(
				(await loadSessionState(fixture.pluginDataDir, "s1"))?.inputs,
			).toEqual(["p2", "p3", "p4"]);
		});
	});
});

describe("holocron vibe pre_agent: setup and notice paths", () => {
	test("without configuration the first prompt injects the setup instruction", async () => {
		await withFixture(
			async (fixture) => {
				const result = await handlePreAgent(
					userPrompt("s1", "bonjour"),
					fixture.env,
				);
				const context = additionalContext(result.output);
				expect(context).toContain(setupInstruction(VIBE_OPERATIONS.setup));
				expect(context).toContain(QUALIFIED_TOOLS.setup);
			},
			{ configure: false },
		);
	});

	test("an invalid configuration produces a notice", async () => {
		await withFixture(async (fixture) => {
			await writeFile(configPathFor(fixture.pluginDataDir), "not json", "utf8");
			const result = await handlePreAgent(
				userPrompt("s1", "bonjour"),
				fixture.env,
			);
			const context = additionalContext(result.output);
			expect(context).toContain("is unreadable or has no absolute");
			expect(context).toContain("Tell the user in one line");
		});
	});

	test("a missing memory directory produces a notice", async () => {
		await withFixture(async (fixture) => {
			await writeConfig(
				configPathFor(fixture.pluginDataDir),
				join(fixture.memoryDir, "does-not-exist"),
			);
			const result = await handlePreAgent(
				userPrompt("s1", "bonjour"),
				fixture.env,
			);
			expect(additionalContext(result.output)).toContain("does not exist");
		});
	});
});

describe("holocron vibe pre_agent: compaction rearm through the session journal (T6-F2)", () => {
	/**
	 * Disarms a session over `transcriptPath`, then asserts that the next
	 * prompt injects nothing and the compaction marker stays unset: the
	 * fail-safe scenarios (absent path, missing/empty/malformed journal).
	 */
	async function expectNoRearm(
		fixture: Fixture,
		transcriptPath: string | undefined,
	): Promise<void> {
		await handleSessionStart(sessionStart("s1"), fixture.env);
		const first = await handlePreAgent(
			userPrompt("s1", "bonjour", transcriptPath),
			fixture.env,
		);
		expect(additionalContext(first.output)).toContain("# holocron");
		await first.afterOutput?.();
		const second = await handlePreAgent(
			userPrompt("s1", "deuxieme message", transcriptPath),
			fixture.env,
		);
		expect(second.output).toBeUndefined();
		expect(second.afterOutput).toBeUndefined();
		const state = await loadSessionState(fixture.pluginDataDir, "s1");
		expect(state?.armed).toBe(false);
		expect(state?.lastCompactionEntryId).toBeNull();
	}

	test("a completed automatic and a completed manual compaction entry each re-inject exactly once, then disarm", async () => {
		for (const trigger of ["automatic", "manual"] as const) {
			await withScopedMemory(async (fixture) => {
				await withTranscript(async (transcriptPath) => {
					const journalFile = join(
						transcriptPath,
						"journal",
						"0000000000000001.jsonl",
					);
					// First prompt: the journal holds no compaction entry yet.
					await handleSessionStart(sessionStart("s1"), fixture.env);
					const first = await handlePreAgent(
						userPrompt("s1", "bonjour", transcriptPath),
						fixture.env,
					);
					expect(additionalContext(first.output)).toContain("# holocron");
					await first.afterOutput?.();
					let state = await loadSessionState(fixture.pluginDataDir, "s1");
					expect(state?.armed).toBe(false);
					expect(state?.lastCompactionEntryId).toBeNull();
					// The compaction completes: the journal gains a completed
					// checkpoint entry with this trigger.
					const entryId = `${COMPACTION_CHECKPOINT_PREFIX}${trigger}-1`;
					await writeFile(
						journalFile,
						projectionDeltaLine([
							compactionEntry(entryId, "completed", trigger),
						]),
						"utf8",
					);
					// The next user prompt re-injects the shared rules and the
					// core startup output exactly once.
					const second = await handlePreAgent(
						userPrompt("s1", "apres compaction", transcriptPath),
						fixture.env,
					);
					const context = additionalContext(second.output);
					expect(context).toContain("# holocron");
					expect(context).toContain("# holocron\nDirectory:");
					state = await loadSessionState(fixture.pluginDataDir, "s1");
					expect(state?.armed).toBe(true);
					expect(state?.lastCompactionEntryId).toBe(entryId);
					await second.afterOutput?.();
					state = await loadSessionState(fixture.pluginDataDir, "s1");
					expect(state?.armed).toBe(false);
					expect(state?.lastCompactionEntryId).toBe(entryId);
					// The same entry does not re-arm again: later prompts inject
					// nothing.
					const third = await handlePreAgent(
						userPrompt("s1", "troisieme message", transcriptPath),
						fixture.env,
					);
					expect(third.output).toBeUndefined();
					expect(third.afterOutput).toBeUndefined();
					expect(
						(await loadSessionState(fixture.pluginDataDir, "s1"))
							?.lastCompactionEntryId,
					).toBe(entryId);
				});
			});
		}
	});

	test("only a newer completed entry re-arms: an observed entry never re-injects twice", async () => {
		await withScopedMemory(async (fixture) => {
			await withTranscript(async (transcriptPath) => {
				const firstId = `${COMPACTION_CHECKPOINT_PREFIX}first`;
				const secondId = `${COMPACTION_CHECKPOINT_PREFIX}second`;
				// The journal already holds a completed entry when the session opens.
				await writeFile(
					join(transcriptPath, "journal", "0000000000000001.jsonl"),
					projectionDeltaLine([compactionEntry(firstId, "completed")]),
					"utf8",
				);
				await handleSessionStart(sessionStart("s1"), fixture.env);
				const turn1 = await handlePreAgent(
					userPrompt("s1", "bonjour", transcriptPath),
					fixture.env,
				);
				expect(additionalContext(turn1.output)).toContain("# holocron");
				await turn1.afterOutput?.();
				expect(
					(await loadSessionState(fixture.pluginDataDir, "s1"))
						?.lastCompactionEntryId,
				).toBe(firstId);
				// The same entry is already observed: the next prompt injects nothing.
				const turn2 = await handlePreAgent(
					userPrompt("s1", "deuxieme message", transcriptPath),
					fixture.env,
				);
				expect(turn2.output).toBeUndefined();
				expect(turn2.afterOutput).toBeUndefined();
				// A newer completed entry in a newer journal file re-arms once more.
				await writeFile(
					join(transcriptPath, "journal", "0000000000000002.jsonl"),
					projectionDeltaLine([compactionEntry(secondId, "completed")]),
					"utf8",
				);
				const turn3 = await handlePreAgent(
					userPrompt("s1", "troisieme message", transcriptPath),
					fixture.env,
				);
				expect(additionalContext(turn3.output)).toContain("# holocron");
				await turn3.afterOutput?.();
				expect(
					(await loadSessionState(fixture.pluginDataDir, "s1"))
						?.lastCompactionEntryId,
				).toBe(secondId);
				const turn4 = await handlePreAgent(
					userPrompt("s1", "quatrieme message", transcriptPath),
					fixture.env,
				);
				expect(turn4.output).toBeUndefined();
			});
		});
	});

	test("an in_progress compaction entry alone does not rearm", async () => {
		await withScopedMemory(async (fixture) => {
			await withTranscript(async (transcriptPath) => {
				const entryId = `${COMPACTION_CHECKPOINT_PREFIX}pending`;
				// Only an in_progress entry: the compaction has not completed.
				await writeFile(
					join(transcriptPath, "journal", "0000000000000001.jsonl"),
					projectionDeltaLine([compactionEntry(entryId, "in_progress")]),
					"utf8",
				);
				await handleSessionStart(sessionStart("s1"), fixture.env);
				const first = await handlePreAgent(
					userPrompt("s1", "bonjour", transcriptPath),
					fixture.env,
				);
				await first.afterOutput?.();
				let state = await loadSessionState(fixture.pluginDataDir, "s1");
				expect(state?.armed).toBe(false);
				expect(state?.lastCompactionEntryId).toBeNull();
				// The next prompt still injects nothing while the entry is in
				// progress.
				const second = await handlePreAgent(
					userPrompt("s1", "deuxieme message", transcriptPath),
					fixture.env,
				);
				expect(second.output).toBeUndefined();
				// Once the same entry completes, the next prompt re-arms.
				await writeFile(
					join(transcriptPath, "journal", "0000000000000002.jsonl"),
					projectionDeltaLine([compactionEntry(entryId, "completed")]),
					"utf8",
				);
				const third = await handlePreAgent(
					userPrompt("s1", "troisieme message", transcriptPath),
					fixture.env,
				);
				expect(additionalContext(third.output)).toContain("# holocron");
				await third.afterOutput?.();
				state = await loadSessionState(fixture.pluginDataDir, "s1");
				expect(state?.armed).toBe(false);
				expect(state?.lastCompactionEntryId).toBe(entryId);
			});
		});
	});

	test("an absent or ill-typed transcript_path never throws and never re-arms", async () => {
		await withScopedMemory(async (fixture) => {
			await handleSessionStart(sessionStart("s1"), fixture.env);
			const first = await handlePreAgent(
				userPrompt("s1", "bonjour"),
				fixture.env,
			);
			expect(additionalContext(first.output)).toContain("# holocron");
			await first.afterOutput?.();
			// Disarmed now; without a usable transcript_path there is nothing
			// to detect, and no turn may throw.
			for (const payload of [
				userPrompt("s1", "deuxieme message"),
				{ ...userPrompt("s1", "troisieme message"), transcript_path: "" },
				{ ...userPrompt("s1", "quatrieme message"), transcript_path: 42 },
			]) {
				const result = await handlePreAgent(payload, fixture.env);
				expect(result.output).toBeUndefined();
				expect(result.afterOutput).toBeUndefined();
			}
			const state = await loadSessionState(fixture.pluginDataDir, "s1");
			expect(state?.armed).toBe(false);
			expect(state?.lastCompactionEntryId).toBeNull();
			expect(state?.inputs).toEqual([
				"deuxieme message",
				"troisieme message",
				"quatrieme message",
			]);
		});
	});

	test("a missing journal directory never throws and never re-arms", async () => {
		await withScopedMemory(async (fixture) => {
			// The transcript root exists but has no journal/ directory.
			await withTempMemory(async (transcriptPath) => {
				await expectNoRearm(fixture, transcriptPath);
			});
		});
	});

	test("an empty journal never throws and never re-arms", async () => {
		await withScopedMemory(async (fixture) => {
			// The journal directory exists but holds no .jsonl file.
			await withTranscript(async (transcriptPath) => {
				await expectNoRearm(fixture, transcriptPath);
			});
			// An empty .jsonl file is the same: no entry, no rearm.
			await withTranscript(
				async (transcriptPath) => {
					await expectNoRearm(fixture, transcriptPath);
				},
				{ "0000000000000001.jsonl": "" },
			);
		});
	});

	test("a malformed journal never throws and never re-arms", async () => {
		await withScopedMemory(async (fixture) => {
			// Unparseable lines only.
			await withTranscript(
				async (transcriptPath) => {
					await expectNoRearm(fixture, transcriptPath);
				},
				{
					"0000000000000001.jsonl": 'not json{\n{"type":"projection_delta"',
				},
			);
			// A valid completed entry next to a malformed line: any parse
			// error fails the whole scan safe (no rearm, marker untouched).
			await withTranscript(
				async (transcriptPath) => {
					await expectNoRearm(fixture, transcriptPath);
				},
				{
					"0000000000000001.jsonl": [
						projectionDeltaLine([
							compactionEntry(
								`${COMPACTION_CHECKPOINT_PREFIX}broken`,
								"completed",
							),
						]),
						"not json{",
					].join("\n"),
				},
			);
		});
	});

	test("an input_kind context turn never triggers detection or prompt capture", async () => {
		await withScopedMemory(async (fixture) => {
			await withTranscript(async (transcriptPath) => {
				const entryId = `${COMPACTION_CHECKPOINT_PREFIX}ctx`;
				await handleSessionStart(sessionStart("s1"), fixture.env);
				// Disarm the session with a prompt over an empty journal.
				const first = await handlePreAgent(
					userPrompt("s1", "bonjour", transcriptPath),
					fixture.env,
				);
				await first.afterOutput?.();
				// The compaction completes in the journal.
				await writeFile(
					join(transcriptPath, "journal", "0000000000000001.jsonl"),
					projectionDeltaLine([compactionEntry(entryId, "completed")]),
					"utf8",
				);
				const before = await loadSessionState(fixture.pluginDataDir, "s1");
				// A context-kind turn: no detection, no capture, no state change.
				const contextTurn = await handlePreAgent(
					{
						hook_event_name: "pre_agent",
						session_id: "s1",
						input_kind: "context",
						prompt: "",
						context: "hook-injected context",
						transcript_path: transcriptPath,
					},
					fixture.env,
				);
				expect(contextTurn.output).toBeUndefined();
				expect(contextTurn.afterOutput).toBeUndefined();
				const after = await loadSessionState(fixture.pluginDataDir, "s1");
				expect(after?.inputs).toEqual(before?.inputs);
				expect(after?.armed).toBe(before?.armed);
				expect(after?.captureValid).toBe(before?.captureValid);
				expect(after?.lastCompactionEntryId).toBeNull();
				// The next genuine user turn detects the entry and re-arms.
				const userTurn = await handlePreAgent(
					userPrompt("s1", "apres contexte", transcriptPath),
					fixture.env,
				);
				expect(additionalContext(userTurn.output)).toContain("# holocron");
				await userTurn.afterOutput?.();
				expect(
					(await loadSessionState(fixture.pluginDataDir, "s1"))
						?.lastCompactionEntryId,
				).toBe(entryId);
			});
		});
	});

	test("the compaction marker never widens the pre_tool write guard", async () => {
		await withFixture(async (fixture) => {
			await saveSessionState(fixture.pluginDataDir, {
				sessionId: "s1",
				inputs: ["sauvegarde ce fait"],
				armed: false,
				lastCompactionEntryId: `${COMPACTION_CHECKPOINT_PREFIX}x`,
				captureValid: true,
				reportedLintCount: 0,
			});
			const result = await handlePreTool(
				preToolPayload("s1", QUALIFIED_TOOLS.save, {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
				}),
				fixture.env,
			);
			const hookOutput = result.hook_specific_output as Record<string, unknown>;
			const toolInput = hookOutput.tool_input as Record<string, unknown>;
			// The trusted context is built exactly as before — kind, session
			// id and stored inputs; the compaction marker plays no role.
			expect(toolInput[CONTEXT_ARGUMENT]).toEqual({
				kind: "main",
				sessionId: "s1",
				inputs: ["sauvegarde ce fait"],
			});
			// A session without trusted state is still denied.
			const denied = await handlePreTool(
				preToolPayload("unknown-session", QUALIFIED_TOOLS.save, {
					quote: "x",
				}),
				fixture.env,
			);
			expect(denied.decision).toBe("deny");
		});
	});
});

describe("holocron vibe pre_tool: strict write guard", () => {
	test("a main-session call gets the trusted context overwritten", async () => {
		await withFixture(async (fixture) => {
			await saveSessionState(fixture.pluginDataDir, {
				sessionId: "s1",
				inputs: ["sauvegarde ce fait"],
				armed: false,
				lastCompactionEntryId: null,
				captureValid: true,
				reportedLintCount: 0,
			});
			const result = await handlePreTool(
				preToolPayload("s1", QUALIFIED_TOOLS.save, {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					// A model-filled context must be overwritten, never trusted.
					[CONTEXT_ARGUMENT]: {
						kind: "main",
						sessionId: "s1",
						inputs: ["fabricated input"],
					},
				}),
				fixture.env,
			);
			const hookOutput = result.hook_specific_output as Record<string, unknown>;
			const toolInput = hookOutput.tool_input as Record<string, unknown>;
			expect(toolInput.quote).toBe("sauvegarde ce fait");
			expect(toolInput[CONTEXT_ARGUMENT]).toEqual({
				kind: "main",
				sessionId: "s1",
				inputs: ["sauvegarde ce fait"],
			});
		});
	});

	test("a subagent call (no state for its session) is denied", async () => {
		await withFixture(async (fixture) => {
			// The main session has state; the subagent session does not.
			await saveSessionState(fixture.pluginDataDir, {
				sessionId: "main-session",
				inputs: ["prompt"],
				armed: false,
				lastCompactionEntryId: null,
				captureValid: true,
				reportedLintCount: 0,
			});
			const result = await handlePreTool(
				preToolPayload("subagent-session", QUALIFIED_TOOLS.save, {
					quote: "prompt",
					file: "KNOWLEDGE",
				}),
				fixture.env,
			);
			expect(result.decision).toBe("deny");
			expect(String(result.reason)).toContain(
				"no trusted holocron session state",
			);
		});
	});

	test("a corrupt or stale state fails closed", async () => {
		await withFixture(async (fixture) => {
			await saveSessionState(fixture.pluginDataDir, emptyState("s1"));
			// Corrupt the real state file of s1.
			await writeFile(
				statePathFor(fixture.pluginDataDir, "s1"),
				"not json",
				"utf8",
			);
			const result = await handlePreTool(
				preToolPayload("s1", QUALIFIED_TOOLS.save, { quote: "x" }),
				fixture.env,
			);
			expect(result.decision).toBe("deny");
		});
	});

	test("a state whose last user capture did not finalize is denied (D1)", async () => {
		await withFixture(async (fixture) => {
			await saveSessionState(fixture.pluginDataDir, {
				...emptyState("s1"),
				inputs: ["sauvegarde ce fait"],
				captureValid: false,
			});
			const result = await handlePreTool(
				preToolPayload("s1", QUALIFIED_TOOLS.save, {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
				}),
				fixture.env,
			);
			expect(result.decision).toBe("deny");
			expect(String(result.reason)).toContain("did not complete");
		});
	});

	test("an unknown holocron tool is denied", async () => {
		await withFixture(async (fixture) => {
			await saveSessionState(fixture.pluginDataDir, emptyState("s1"));
			const result = await handlePreTool(
				preToolPayload(
					"s1",
					`${QUALIFIED_TOOLS.save.split(".")[0]}.unknown`,
					{},
				),
				fixture.env,
			);
			expect(result.decision).toBe("deny");
		});
	});

	test("a payload without a session id is denied, never throws", async () => {
		await withFixture(async (fixture) => {
			const result = await handlePreTool(
				{ hook_event_name: "pre_tool", tool_name: QUALIFIED_TOOLS.save },
				fixture.env,
			);
			expect(result.decision).toBe("deny");
		});
	});
});

function emptyState(sessionId: string) {
	return {
		sessionId,
		inputs: [] as string[],
		armed: false,
		lastCompactionEntryId: null,
		captureValid: false,
		reportedLintCount: 0,
	};
}

describe("holocron vibe post_tool: maintenance and notice deduplication", () => {
	test("a successful write with new problems appends one lint notice, once", async () => {
		await withFixture(
			async (fixture) => {
				await saveSessionState(fixture.pluginDataDir, {
					...emptyState("s1"),
					captureValid: true,
				});
				const first = await handlePostTool(
					postToolPayload("s1", QUALIFIED_TOOLS.save, "success"),
					fixture.env,
				);
				const notice = additionalContext(first.output);
				// The notice is the core's canonical template, pinned in full with
				// the qualified Vibe lint command (T6-F3, T6-F5).
				expect(notice).toBe(
					`holocron: the lint found 2 problem(s) in ${fixture.memoryDir}. Tell the user in one line to run ${VIBE_OPERATIONS.lintCommand}.`,
				);
				let state = await loadSessionState(fixture.pluginDataDir, "s1");
				expect(state?.reportedLintCount).toBe(2);
				// Maintenance never changes the capture validity bit (D2).
				expect(state?.captureValid).toBe(true);
				// The same count is not reported again.
				const second = await handlePostTool(
					postToolPayload("s1", QUALIFIED_TOOLS.edit, "success"),
					fixture.env,
				);
				expect(second.output).toBeUndefined();
				state = await loadSessionState(fixture.pluginDataDir, "s1");
				expect(state?.reportedLintCount).toBe(2);
				expect(state?.captureValid).toBe(true);
			},
			{ problems: true },
		);
	});

	test("a new problem count is reported again, a zero count never is", async () => {
		await withFixture(
			async (fixture) => {
				await saveSessionState(fixture.pluginDataDir, {
					...emptyState("s1"),
					captureValid: true,
					reportedLintCount: 5,
				});
				// The stored count 5 differs from the current 2: a new notice.
				const changed = await handlePostTool(
					postToolPayload("s1", QUALIFIED_TOOLS.forget, "success"),
					fixture.env,
				);
				expect(additionalContext(changed.output)).toContain("2 problem(s)");
				// The capture validity bit survives the maintenance decision.
				expect(
					(await loadSessionState(fixture.pluginDataDir, "s1"))?.captureValid,
				).toBe(true);
				// A failed tool never triggers maintenance.
				const failed = await handlePostTool(
					postToolPayload("s1", QUALIFIED_TOOLS.save, "failure"),
					fixture.env,
				);
				expect(failed.output).toBeUndefined();
			},
			{ problems: true },
		);
		await withFixture(async (fixture) => {
			await saveSessionState(fixture.pluginDataDir, emptyState("s1"));
			// A clean memory: no notice.
			const clean = await handlePostTool(
				postToolPayload("s1", QUALIFIED_TOOLS.save, "success"),
				fixture.env,
			);
			expect(clean.output).toBeUndefined();
		}, {});
	});

	test("setup and lint never trigger a second maintenance run", async () => {
		await withFixture(
			async (fixture) => {
				await saveSessionState(fixture.pluginDataDir, {
					...emptyState("s1"),
					captureValid: true,
				});
				for (const tool of [QUALIFIED_TOOLS.setup, QUALIFIED_TOOLS.lint]) {
					const result = await handlePostTool(
						postToolPayload("s1", tool, "success"),
						fixture.env,
					);
					expect(result.output).toBeUndefined();
				}
				const state = await loadSessionState(fixture.pluginDataDir, "s1");
				expect(state?.reportedLintCount).toBe(0);
				expect(state?.captureValid).toBe(true);
			},
			{ problems: true },
		);
	});

	test("a session without trusted state gets no notice and no state is created", async () => {
		await withFixture(
			async (fixture) => {
				const result = await handlePostTool(
					postToolPayload("unknown-session", QUALIFIED_TOOLS.save, "success"),
					fixture.env,
				);
				expect(result.output).toBeUndefined();
				// No trusted state: no maintenance decision and no state file.
				expect(
					await loadSessionState(fixture.pluginDataDir, "unknown-session"),
				).toBeUndefined();
				expect(
					existsSync(statePathFor(fixture.pluginDataDir, "unknown-session")),
				).toBe(false);
			},
			{ problems: true },
		);
	});
});

describe("holocron vibe pre_agent: capture validity (D1)", () => {
	test("a failed later user capture invalidates an old valid state: pre_tool and MCP refuse the old quote, memory bytes unchanged", async () => {
		await withFixture(async (fixture) => {
			// A fully valid old state: captureValid true with an old quote,
			// armed so the next user turn computes the startup message.
			await saveSessionState(fixture.pluginDataDir, {
				sessionId: "s1",
				inputs: ["sauvegarde ce fait"],
				armed: true,
				lastCompactionEntryId: null,
				captureValid: true,
				reportedLintCount: 0,
			});
			// A non-empty nested fixture plus an empty directory and a dotfile,
			// so the snapshot below covers nested files, empty directories and
			// dotfiles, not only top-level names.
			await mkdir(join(fixture.memoryDir, "notes"), { recursive: true });
			await writeFile(
				join(fixture.memoryDir, "notes", "keep.md"),
				"# Keep\n\nThis nested note must keep every byte.\n",
				"utf8",
			);
			await mkdir(join(fixture.memoryDir, "notes", "empty"));
			await writeFile(
				join(fixture.memoryDir, ".hidden"),
				"dotfile bytes\n",
				"utf8",
			);
			await symlink("missing-target", join(fixture.memoryDir, "broken-link"));
			// Force the attempted capture to fail: KNOWLEDGE.md as a directory
			// makes the core index build throw while the armed turn computes
			// the startup message (the state file itself stays readable).
			await mkdir(join(fixture.memoryDir, "KNOWLEDGE.md"), {
				recursive: true,
			});
			// Complete recursive snapshot after the fault setup and before the
			// attempted capture: every descendant's relative path, kind and raw
			// content (base64), including dotfiles and empty directories.
			const memoryBefore = await snapshotMemoryTree(fixture.memoryDir);
			expect(memoryBefore).toContainEqual({
				relativePath: "broken-link",
				kind: "symlink",
				contentBase64: Buffer.from("missing-target", "utf8").toString("base64"),
			});
			await expect(
				handlePreAgent(userPrompt("s1", "nouveau message"), fixture.env),
			).rejects.toThrow();
			// Best-effort invalidation persisted: captureValid false, the old
			// inputs and every other field preserved.
			const state = await loadSessionState(fixture.pluginDataDir, "s1");
			expect(state?.captureValid).toBe(false);
			expect(state?.inputs).toEqual(["sauvegarde ce fait"]);
			expect(state?.armed).toBe(true);
			// The pre-tool guard denies the old quote.
			const guard = await handlePreTool(
				preToolPayload("s1", QUALIFIED_TOOLS.save, {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
				}),
				fixture.env,
			);
			expect(guard.decision).toBe("deny");
			expect(String(guard.reason)).toContain("did not complete");
			// A direct MCP call with the old context is refused as well.
			const server = createHolocronServer({
				pluginDataDir: fixture.pluginDataDir,
			});
			const [clientTransport, serverTransport] =
				InMemoryTransport.createLinkedPair();
			await server.connect(serverTransport);
			const client = new Client(
				{ name: "d1-capture-test", version: "0.0.0" },
				{ capabilities: {} },
			);
			await client.connect(clientTransport);
			try {
				const result = await client.callTool({
					name: TOOL_NAMES.save,
					arguments: {
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						entry: `### Fake\n- **Decision**: x\n- **Date**: ${TODAY}`,
						[CONTEXT_ARGUMENT]: {
							kind: "main",
							sessionId: "s1",
							inputs: ["sauvegarde ce fait"],
						},
					},
				});
				expect((result as { isError?: boolean }).isError).toBe(true);
				expect(textOf(result)).toContain("did not complete");
			} finally {
				await client.close();
			}
			// All memory bytes remain unchanged: the complete snapshot — every
			// descendant's path, kind and raw content — equals the baseline
			// taken after the fault setup and before the attempted capture.
			expect(await snapshotMemoryTree(fixture.memoryDir)).toEqual(memoryBefore);
		});
	});

	test("a failure in the post-output finalization invalidates best-effort and fails the turn (D1)", async () => {
		await withScopedMemory(async (fixture) => {
			// Valid old state, armed: the next user turn captures and owes a
			// post-output finalizer (the disarm write).
			await saveSessionState(fixture.pluginDataDir, {
				sessionId: "s1",
				inputs: ["sauvegarde ce fait"],
				armed: true,
				lastCompactionEntryId: null,
				captureValid: true,
				reportedLintCount: 0,
			});
			// A non-empty nested fixture plus an empty directory and a dotfile
			// (alongside the scoped KNOWLEDGE.md), so the snapshots below cover
			// nested files, empty directories and dotfiles, not only names.
			await mkdir(join(fixture.memoryDir, "notes"), { recursive: true });
			await writeFile(
				join(fixture.memoryDir, "notes", "keep.md"),
				"# Keep\n\nThis nested note must keep every byte.\n",
				"utf8",
			);
			await mkdir(join(fixture.memoryDir, "notes", "empty"));
			await writeFile(
				join(fixture.memoryDir, ".hidden"),
				"dotfile bytes\n",
				"utf8",
			);
			await symlink("missing-target", join(fixture.memoryDir, "broken-link"));
			// Complete recursive snapshot before the attempted capture: every
			// descendant's relative path, kind and raw content (base64).
			const beforeCapture = await snapshotMemoryTree(fixture.memoryDir);
			expect(beforeCapture).toContainEqual({
				relativePath: "broken-link",
				kind: "symlink",
				contentBase64: Buffer.from("missing-target", "utf8").toString("base64"),
			});
			const result = await handlePreAgent(
				userPrompt("s1", "nouveau message"),
				fixture.env,
			);
			expect(additionalContext(result.output)).toBeDefined();
			if (result.afterOutput === undefined) {
				throw new Error("expected the post-output finalizer to be owed");
			}
			// The capture write succeeded: the new prompt is retained and the
			// prior validity is carried unchanged by the intermediate write.
			let state = await loadSessionState(fixture.pluginDataDir, "s1");
			expect(state?.inputs).toEqual(["sauvegarde ce fait", "nouveau message"]);
			expect(state?.captureValid).toBe(true);
			// Force the finalizer write to fail exactly once via spyOn on
			// writeFileAtomic (works as root and does not depend on temp naming).
			const originalWriteFileAtomic = storage.writeFileAtomic;
			const spy = spyOn(storage, "writeFileAtomic").mockImplementationOnce(
				async () => {
					throw new Error("injected finalizer write failure");
				},
			);
			let beforeFinalizer: MemoryTreeEntry[] = [];
			try {
				// Complete recursive snapshot immediately before the finalizer;
				// the fault setup above does not touch the memory directory.
				beforeFinalizer = await snapshotMemoryTree(fixture.memoryDir);
				await expect(result.afterOutput()).rejects.toThrow(
					"injected finalizer write failure",
				);
			} finally {
				spy.mockRestore();
				expect(storage.writeFileAtomic).toBe(originalWriteFileAtomic);
			}
			// Immediately after the rejected finalizer, every memory byte is
			// still unchanged: the best-effort invalidation writes only the
			// state directory, never the memory directory.
			const afterFinalizer = await snapshotMemoryTree(fixture.memoryDir);
			expect(afterFinalizer).toEqual(beforeFinalizer);
			// The invalidating write persisted: captureValid false, the captured
			// inputs preserved, the disarm not applied (the finalizer failed).
			state = await loadSessionState(fixture.pluginDataDir, "s1");
			expect(state?.captureValid).toBe(false);
			expect(state?.inputs).toEqual(["sauvegarde ce fait", "nouveau message"]);
			expect(state?.armed).toBe(true);
			// The pre-tool guard denies the old quote now.
			const guard = await handlePreTool(
				preToolPayload("s1", QUALIFIED_TOOLS.save, {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
				}),
				fixture.env,
			);
			expect(guard.decision).toBe("deny");
			// A direct MCP call with the old context is refused as well.
			const server = createHolocronServer({
				pluginDataDir: fixture.pluginDataDir,
			});
			const [clientTransport, serverTransport] =
				InMemoryTransport.createLinkedPair();
			await server.connect(serverTransport);
			const client = new Client(
				{ name: "d1-finalizer-test", version: "0.0.0" },
				{ capabilities: {} },
			);
			await client.connect(clientTransport);
			try {
				const result = await client.callTool({
					name: TOOL_NAMES.save,
					arguments: {
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						entry: `### Fake\n- **Decision**: x\n- **Date**: ${TODAY}`,
						[CONTEXT_ARGUMENT]: {
							kind: "main",
							sessionId: "s1",
							inputs: ["sauvegarde ce fait", "nouveau message"],
						},
					},
				});
				expect((result as { isError?: boolean }).isError).toBe(true);
				expect(textOf(result)).toContain("did not complete");
			} finally {
				await client.close();
			}
			// After the final MCP refusal, every memory byte is still unchanged:
			// the complete snapshot equals both baselines — before the attempted
			// capture and immediately before the finalizer.
			const afterRefusal = await snapshotMemoryTree(fixture.memoryDir);
			expect(afterRefusal).toEqual(beforeCapture);
			expect(afterRefusal).toEqual(beforeFinalizer);
		});
	});

	test("an old record without captureValid fails closed and a later successful capture sets it true (D1)", async () => {
		await withScopedMemory(async (fixture) => {
			// Simulate an older adapter's state record: no captureValid field.
			await saveSessionState(fixture.pluginDataDir, emptyState("s1"));
			await writeFile(
				statePathFor(fixture.pluginDataDir, "s1"),
				JSON.stringify({
					sessionId: "s1",
					inputs: ["old quote"],
					armed: false,
					lastCompactionEntryId: null,
					reportedLintCount: 0,
				}),
				"utf8",
			);
			// The old record is rejected as malformed (fails closed): the guard
			// denies even though the old quote appears in the raw record.
			const guard = await handlePreTool(
				preToolPayload("s1", QUALIFIED_TOOLS.save, {
					quote: "old quote",
					file: "KNOWLEDGE",
				}),
				fixture.env,
			);
			expect(guard.decision).toBe("deny");
			// A later successful genuine-user capture re-creates the state and
			// sets captureValid true (the old inputs are dropped with the
			// rejected record, as for any malformed state).
			const result = await handlePreAgent(
				userPrompt("s1", "nouveau message"),
				fixture.env,
			);
			expect(additionalContext(result.output)).toBeDefined();
			await result.afterOutput?.();
			const state = await loadSessionState(fixture.pluginDataDir, "s1");
			expect(state?.captureValid).toBe(true);
			expect(state?.inputs).toEqual(["nouveau message"]);
		});
	});

	test("the pre-agent entry point exits non-zero when the attempted capture fails (strict skip)", async () => {
		await withFixture(async (fixture) => {
			await saveSessionState(fixture.pluginDataDir, {
				sessionId: "s1",
				inputs: ["sauvegarde ce fait"],
				armed: true,
				lastCompactionEntryId: null,
				captureValid: true,
				reportedLintCount: 0,
			});
			await mkdir(join(fixture.memoryDir, "KNOWLEDGE.md"), {
				recursive: true,
			});
			const run = await runHookProcess(
				"pre-agent",
				JSON.stringify(userPrompt("s1", "nouveau message")),
				{
					...process.env,
					PLUGIN_DATA: fixture.pluginDataDir,
					PLUGIN_ROOT: fixture.pluginRoot,
				},
			);
			// The strict prompt-capture hook fails closed: a non-zero exit, no
			// successful response printed, and the invalidation persisted by the
			// spawned hook process itself.
			expect(run.exitCode).toBe(1);
			expect(run.stdout).toBe("");
			const state = await loadSessionState(fixture.pluginDataDir, "s1");
			expect(state?.captureValid).toBe(false);
			expect(state?.inputs).toEqual(["sauvegarde ce fait"]);
		});
	});
});

describe("holocron vibe session state files", () => {
	test("the state round-trips through the entry-point contract", async () => {
		await withFixture(async (fixture) => {
			await handleSessionStart(sessionStart("s1"), fixture.env);
			const raw = await readFile(
				statePathFor(fixture.pluginDataDir, "s1"),
				"utf8",
			);
			expect(JSON.parse(raw).sessionId).toBe("s1");
			expect(JSON.parse(raw).armed).toBe(true);
			expect(JSON.parse(raw).lastCompactionEntryId).toBeNull();
		});
	});
});

// ---------------------------------------------------------------------------
// Entry point: the hook process Vibe actually spawns
// ---------------------------------------------------------------------------

const HOOKS_ENTRY = join(REPO_ROOT, "src", "adapters", "vibe", "hooks.ts");

interface HookRun {
	readonly stdout: string;
	readonly stderr: string;
	readonly exitCode: number;
}

/** Spawns the hook entry point the way Vibe does: payload on stdin, JSON on stdout. */
async function runHookProcess(
	subcommand: string,
	payload: string,
	env: NodeJS.ProcessEnv,
): Promise<HookRun> {
	const process = Bun.spawn({
		cmd: ["bun", HOOKS_ENTRY, subcommand],
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env,
	});
	const writer = process.stdin;
	writer.write(payload);
	writer.end();
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(process.stdout).text(),
		new Response(process.stderr).text(),
		process.exited,
	]);
	return { stdout, stderr, exitCode };
}

describe("holocron vibe hook entry point", () => {
	test("pre-agent answers one JSON object on stdout and exits 0", async () => {
		await withFixture(async (fixture) => {
			const run = await runHookProcess(
				"pre-agent",
				JSON.stringify(userPrompt("s1", "bonjour #wp")),
				{
					...process.env,
					PLUGIN_DATA: fixture.pluginDataDir,
					PLUGIN_ROOT: fixture.pluginRoot,
				},
			);
			expect(run.exitCode).toBe(0);
			const output = JSON.parse(run.stdout) as Record<string, unknown>;
			expect(additionalContext(output)).toContain("# holocron");
		});
	});

	test("pre-agent re-injects after a compaction entry appears, across hook processes", async () => {
		await withScopedMemory(async (fixture) => {
			await withTranscript(async (transcriptPath) => {
				const env = {
					...process.env,
					PLUGIN_DATA: fixture.pluginDataDir,
					PLUGIN_ROOT: fixture.pluginRoot,
				};
				// First hook process: a fresh session arms and injects; the empty
				// journal leaves the compaction marker unset.
				const first = await runHookProcess(
					"pre-agent",
					JSON.stringify(userPrompt("s1", "bonjour", transcriptPath)),
					env,
				);
				expect(first.exitCode).toBe(0);
				expect(additionalContext(JSON.parse(first.stdout))).toContain(
					"# holocron",
				);
				expect(
					(await loadSessionState(fixture.pluginDataDir, "s1"))
						?.lastCompactionEntryId,
				).toBeNull();
				// The compaction completes in the journal between the two runs.
				const entryId = `${COMPACTION_CHECKPOINT_PREFIX}proc`;
				await writeFile(
					join(transcriptPath, "journal", "0000000000000001.jsonl"),
					projectionDeltaLine([compactionEntry(entryId, "completed")]),
					"utf8",
				);
				// Second hook process: the newer completed entry re-arms and
				// re-injects exactly once.
				const second = await runHookProcess(
					"pre-agent",
					JSON.stringify(userPrompt("s1", "apres compaction", transcriptPath)),
					env,
				);
				expect(second.exitCode).toBe(0);
				expect(additionalContext(JSON.parse(second.stdout))).toContain(
					"# holocron",
				);
				expect(
					(await loadSessionState(fixture.pluginDataDir, "s1"))
						?.lastCompactionEntryId,
				).toBe(entryId);
				// Third hook process: the same entry does not re-arm again.
				const third = await runHookProcess(
					"pre-agent",
					JSON.stringify(userPrompt("s1", "troisieme message", transcriptPath)),
					env,
				);
				expect(third.exitCode).toBe(0);
				expect(third.stdout).toBe("");
			});
		});
	});

	test("pre-tool without trusted state answers a denial and exits 0", async () => {
		await withFixture(async (fixture) => {
			const run = await runHookProcess(
				"pre-tool",
				JSON.stringify(
					preToolPayload("unknown-session", QUALIFIED_TOOLS.save, {
						quote: "x",
					}),
				),
				{
					...process.env,
					PLUGIN_DATA: fixture.pluginDataDir,
					PLUGIN_ROOT: fixture.pluginRoot,
				},
			);
			expect(run.exitCode).toBe(0);
			const output = JSON.parse(run.stdout) as Record<string, unknown>;
			expect(output.decision).toBe("deny");
		});
	});

	test("malformed stdin exits 1: the strict pre-tool hook fails closed in Vibe", async () => {
		await withFixture(async (fixture) => {
			const run = await runHookProcess("pre-tool", "not json{", {
				...process.env,
				PLUGIN_DATA: fixture.pluginDataDir,
				PLUGIN_ROOT: fixture.pluginRoot,
			});
			// A non-zero exit is a strict hook failure, which Vibe turns into a
			// denial of the tool call.
			expect(run.exitCode).toBe(1);
		});
	});

	test("an unknown subcommand exits 2 with the usage on stderr", async () => {
		await withFixture(async (fixture) => {
			const run = await runHookProcess("unknown", "{}", {
				...process.env,
				PLUGIN_DATA: fixture.pluginDataDir,
				PLUGIN_ROOT: fixture.pluginRoot,
			});
			expect(run.exitCode).toBe(2);
			expect(run.stderr).toContain("usage:");
		});
	});

	test("a missing PLUGIN_DATA fails closed: denial for pre-tool, error otherwise", async () => {
		const env = { ...process.env };
		delete env.PLUGIN_DATA;
		delete env.PLUGIN_ROOT;
		const denied = await runHookProcess(
			"pre-tool",
			JSON.stringify(preToolPayload("s1", QUALIFIED_TOOLS.save, {})),
			env,
		);
		expect(denied.exitCode).toBe(0);
		expect(
			(JSON.parse(denied.stdout) as Record<string, unknown>).decision,
		).toBe("deny");
		const failed = await runHookProcess("pre-agent", "{}", env);
		expect(failed.exitCode).toBe(1);
	});

	test("pre_tool and post_tool reject non-prefixed or foreign tool names", async () => {
		await withFixture(async (fixture) => {
			await saveSessionState(fixture.pluginDataDir, {
				sessionId: "s1",
				inputs: ["sauvegarde ce fait"],
				armed: false,
				lastCompactionEntryId: null,
				captureValid: true,
				reportedLintCount: 0,
			});
			for (const badTool of ["other.save", "save"]) {
				const denied = await handlePreTool(
					preToolPayload("s1", badTool, {}),
					fixture.env,
				);
				expect(denied.decision).toBe("deny");
				const post = await handlePostTool(
					{
						hook_event_name: "post_tool",
						session_id: "s1",
						tool_name: badTool,
						tool_status: "success",
					},
					fixture.env,
				);
				expect(post.output).toBeUndefined();
			}
		});
	});

	test("stdin null without argv[0] exits 1 with an object error", async () => {
		await withFixture(async (fixture) => {
			const proc = Bun.spawn(
				["bun", join(REPO_ROOT, "src", "adapters", "vibe", "hooks.ts")],
				{
					stdin: new Response("null"),
					stdout: "pipe",
					stderr: "pipe",
					env: {
						...process.env,
						PLUGIN_DATA: fixture.pluginDataDir,
						PLUGIN_ROOT: fixture.pluginRoot,
					},
				},
			);
			const [exitCode, stderr] = await Promise.all([
				proc.exited,
				new Response(proc.stderr).text(),
			]);
			expect(exitCode).toBe(1);
			expect(stderr).toContain("stdin JSON must be an object");
		});
	});
});

describe("holocron vibe external literal naming anchors (T3)", () => {
	test("pre_tool keys on the literal external name mcp_holocron.save", async () => {
		await withFixture(async (fixture) => {
			await saveSessionState(fixture.pluginDataDir, {
				...emptyState("s1"),
				inputs: ["sauvegarde ce fait"],
				captureValid: true,
			});
			// A valid captured session gets the trusted context overwrite,
			// driven by the literal external payload name.
			const result = await handlePreTool(
				preToolPayload("s1", "mcp_holocron.save", {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
					// A model-filled context must be overwritten, never trusted.
					[CONTEXT_ARGUMENT]: {
						kind: "main",
						sessionId: "s1",
						inputs: ["fabricated input"],
					},
				}),
				fixture.env,
			);
			const hookOutput = result.hook_specific_output as Record<string, unknown>;
			const toolInput = hookOutput.tool_input as Record<string, unknown>;
			expect(toolInput.quote).toBe("sauvegarde ce fait");
			expect(toolInput[CONTEXT_ARGUMENT]).toEqual({
				kind: "main",
				sessionId: "s1",
				inputs: ["sauvegarde ce fait"],
			});
			// An unknown session is denied even with the literal external name.
			const denied = await handlePreTool(
				preToolPayload("unknown-session", "mcp_holocron.save", {
					quote: "x",
				}),
				fixture.env,
			);
			expect(denied.decision).toBe("deny");
			expect(String(denied.reason)).toContain(
				"no trusted holocron session state",
			);
		});
	});

	test("post_tool maintenance keys on the literal external names", async () => {
		await withFixture(
			async (fixture) => {
				await saveSessionState(fixture.pluginDataDir, {
					...emptyState("s1"),
					captureValid: true,
				});
				// Same interception pattern as the mcp.test.ts call-count
				// regression: count the core maintenance runs.
				const original = maintenance.maintain;
				let maintainCalls = 0;
				const spy = spyOn(maintenance, "maintain").mockImplementation(
					async (dataDir: string) => {
						maintainCalls++;
						return original(dataDir);
					},
				);
				try {
					// Literal mcp_holocron.save success: exactly one maintenance.
					const saved = await handlePostTool(
						postToolPayload("s1", "mcp_holocron.save", "success"),
						fixture.env,
					);
					expect(maintainCalls).toBe(1);
					expect(additionalContext(saved.output)).toContain("problem(s)");
					// Literal mcp_holocron.setup and mcp_holocron.lint: no maintenance.
					const setup = await handlePostTool(
						postToolPayload("s1", "mcp_holocron.setup", "success"),
						fixture.env,
					);
					expect(setup.output).toBeUndefined();
					const lint = await handlePostTool(
						postToolPayload("s1", "mcp_holocron.lint", "success"),
						fixture.env,
					);
					expect(lint.output).toBeUndefined();
					expect(maintainCalls).toBe(1);
				} finally {
					spy.mockRestore();
				}
			},
			{ problems: true },
		);
	});

	test("the old plugin_holocron_holocron.save name is not a holocron tool (fail closed)", async () => {
		await withFixture(async (fixture) => {
			// A fully valid captured session: the old derivation's name is still
			// denied, proving the guard keys on the external mcp_ name.
			await saveSessionState(fixture.pluginDataDir, {
				...emptyState("s1"),
				inputs: ["sauvegarde ce fait"],
				captureValid: true,
			});
			const denied = await handlePreTool(
				preToolPayload("s1", "plugin_holocron_holocron.save", {
					quote: "sauvegarde ce fait",
					file: "KNOWLEDGE",
				}),
				fixture.env,
			);
			expect(denied.decision).toBe("deny");
			expect(String(denied.reason)).toContain("unknown holocron tool");
			// The post-tool hook ignores the old name too: no maintenance.
			const original = maintenance.maintain;
			let maintainCalls = 0;
			const spy = spyOn(maintenance, "maintain").mockImplementation(
				async (dataDir: string) => {
					maintainCalls++;
					return original(dataDir);
				},
			);
			try {
				const post = await handlePostTool(
					postToolPayload("s1", "plugin_holocron_holocron.save", "success"),
					fixture.env,
				);
				expect(post.output).toBeUndefined();
				expect(maintainCalls).toBe(0);
			} finally {
				spy.mockRestore();
			}
		});
	});
});
