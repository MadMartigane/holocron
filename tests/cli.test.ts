import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	ProvenanceStore,
	SAVE_TOOL,
	SETUP_INSTRUCTION,
	saveConfig,
} from "../src/index.ts";
import type { JsonRpcResponse } from "../src/mcp.ts";
import { cleanEnv, createTempDirTracker } from "./helpers.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/cli.ts");
const MCP_ENTRY = resolve(import.meta.dir, "../src/mcp.ts");
const TODAY = "2026-11-25";
const { makeTempDir, cleanup } = createTempDirTracker();

afterEach(cleanup);

interface CliResult {
	readonly exitCode: number;
	readonly stdout: string;
	readonly stderr: string;
}

async function runCli(
	args: readonly string[],
	stdinText?: string,
	envOverrides: Record<string, string | undefined> = {},
): Promise<CliResult> {
	const proc = Bun.spawn(["bun", CLI_ENTRY, ...args], {
		stdin: stdinText !== undefined ? "pipe" : "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: cleanEnv(envOverrides),
	});
	if (stdinText !== undefined && proc.stdin) {
		proc.stdin.write(stdinText);
		proc.stdin.end();
	}
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

function parseStrictHookOutput(stdout: string): {
	injectSteps: { systemMessage: { systemMessage: string } }[];
	terminationBehavior: "";
} {
	const parsed = JSON.parse(stdout) as Record<string, unknown>;
	expect(Object.keys(parsed).sort()).toEqual(["injectSteps", "terminationBehavior"]);
	expect(parsed.terminationBehavior).toBe("");
	expect(Array.isArray(parsed.injectSteps)).toBe(true);
	return parsed as {
		injectSteps: { systemMessage: { systemMessage: string } }[];
		terminationBehavior: "";
	};
}

async function seedMemory(dataDir: string): Promise<void> {
	await mkdir(dataDir, { recursive: true });
	await writeFile(
		join(dataDir, "KNOWLEDGE.md"),
		`---
holocron-format: 1
---

# KNOWLEDGE

## Entries

### Alpha unrelated
- **Date**: ${TODAY}
- **Scope**: billing
- **Category**: fact
- **Decision**: Billing runs monthly.

### Pof bug note
- **Date**: ${TODAY}
- **Scope**: pof
- **Category**: pitfall
- **Decision**: Always validate pof payloads.
`,
		"utf8",
	);
}

describe("holocron CLI", () => {
	test("lint <dir> and bare <dir> return 0 (clean), 1 (problems), and 2 (usage error)", async () => {
		const root = await makeTempDir();
		const cleanDir = join(root, "clean");
		const brokenDir = join(root, "broken");
		const missingConfig = join(root, "missing-config.json");

		await seedMemory(cleanDir);
		const cleanLint = await runCli(["lint", cleanDir]);
		expect(cleanLint.exitCode).toBe(0);
		expect(cleanLint.stdout).toContain("repaired:");
		expect(cleanLint.stdout).toContain("needs decision:");
		expect(cleanLint.stdout).toContain("0 need a decision");

		const cleanBare = await runCli([cleanDir]);
		expect(cleanBare.exitCode).toBe(0);
		expect(cleanBare.stdout).toContain("0 need a decision");

		await seedMemory(brokenDir);
		await writeFile(join(brokenDir, "orphan.md"), "# Orphan note without frontmatter\n", "utf8");
		const brokenLint = await runCli(["lint", brokenDir]);
		expect(brokenLint.exitCode).toBe(1);
		expect(brokenLint.stdout).toContain("HL2");

		const brokenBare = await runCli([brokenDir]);
		expect(brokenBare.exitCode).toBe(1);

		const unknownFlag = await runCli(["--not-a-flag"]);
		expect(unknownFlag.exitCode).toBe(2);

		const tooManyArgs = await runCli(["lint", cleanDir, brokenDir]);
		expect(tooManyArgs.exitCode).toBe(2);

		const unsetConfig = await runCli(["lint", "--config", missingConfig]);
		expect(unsetConfig.exitCode).toBe(2);
	});

	test("configured holocron lint clears pendingLintNotice while ad-hoc lint <dir> does not", async () => {
		const root = await makeTempDir();
		const configPath = join(root, "holocron.json");
		const stateDir = join(root, "state");
		const dataDir = join(root, "memory");
		await seedMemory(dataDir);
		await saveConfig(dataDir, configPath);

		const store = new ProvenanceStore(stateDir);
		await store.recordLintCount(1, dataDir);

		const adHoc = await runCli(["lint", dataDir, "--state-dir", stateDir]);
		expect(adHoc.exitCode).toBe(0);
		expect(await store.consumePendingLintNotice()).toContain("1 problem(s)");

		await store.recordLintCount(2, dataDir);
		const configured = await runCli(["lint", "--config", configPath, "--state-dir", stateDir]);
		expect(configured.exitCode).toBe(0);
		expect(await store.consumePendingLintNotice()).toBeUndefined();
	});

	test("holocron mcp rejects --session with exit code 2", async () => {
		const res = await runCli(["mcp", "--session", "foo"]);
		expect(res.exitCode).toBe(2);
		expect(res.stderr).toContain("--session");
	});

	test("index --prompt outputs scoped index ranking", async () => {
		const root = await makeTempDir();
		const configPath = join(root, "holocron.json");
		const stateDir = join(root, "state");
		const dataDir = join(root, "memory");
		await seedMemory(dataDir);
		await saveConfig(dataDir, configPath);

		const res = await runCli([
			"index",
			"--config",
			configPath,
			"--state-dir",
			stateDir,
			"--prompt",
			"bug #pof",
		]);
		expect(res.exitCode).toBe(0);
		const pofPos = res.stdout.indexOf("Pof bug note");
		const billingPos = res.stdout.indexOf("Alpha unrelated");
		expect(pofPos).toBeGreaterThan(-1);
		expect(billingPos).toBeGreaterThan(-1);
		expect(pofPos).toBeLessThan(billingPos);
	});

	test("record-input stores direct arg and stdin '-' with turn-key dedupe", async () => {
		const root = await makeTempDir();
		const stateDir = join(root, "state");
		const store = new ProvenanceStore(stateDir);

		const argRes = await runCli([
			"record-input",
			"--state-dir",
			stateDir,
			"--session",
			"s1",
			"first recorded message",
		]);
		expect(argRes.exitCode).toBe(0);
		expect(await store.getRecentInputs("s1")).toEqual(["first recorded message"]);

		const stdinRes = await runCli(
			[
				"record-input",
				"--state-dir",
				stateDir,
				"--session",
				"s2",
				"--turn-key",
				"s2:1",
				"-",
			],
			"piped message body\n",
		);
		expect(stdinRes.exitCode).toBe(0);
		// Duplicate turn key must not append twice.
		const dupRes = await runCli(
			[
				"record-input",
				"--state-dir",
				stateDir,
				"--session",
				"s2",
				"--turn-key",
				"s2:1",
				"-",
			],
			"piped message body\n",
		);
		expect(dupRes.exitCode).toBe(0);
		expect(await store.getRecentInputs("s2")).toEqual(["piped message body"]);
	});
});

describe("holocron hook agy-pre-invocation", () => {
	test("invocationNum > 0 returns immediate no-op and does not record input or inject", async () => {
		const root = await makeTempDir();
		const configPath = join(root, "holocron.json");
		const stateDir = join(root, "state");
		const store = new ProvenanceStore(stateDir);

		const res = await runCli(
			["hook", "agy-pre-invocation", "--config", configPath, "--state-dir", stateDir],
			JSON.stringify({
				invocationNum: 1,
				conversationId: "conv-1",
				lastUserInput: "should not be recorded",
				initialNumSteps: 5,
			}),
		);
		expect(res.exitCode).toBe(0);
		expect(parseStrictHookOutput(res.stdout)).toEqual({
			injectSteps: [],
			terminationBehavior: "",
		});
		expect(await store.getRecentInputs("conv-1")).toEqual([]);
	});

	test("unconfigured state injects SETUP_INSTRUCTION once, then no-op on next turn", async () => {
		const root = await makeTempDir();
		const configPath = join(root, "holocron.json");
		const stateDir = join(root, "state");

		const first = await runCli(
			["hook", "agy-pre-invocation", "--config", configPath, "--state-dir", stateDir],
			JSON.stringify({
				invocationNum: 0,
				conversationId: "conv-setup",
				lastUserInput: "hello",
				initialNumSteps: 0,
			}),
		);
		expect(first.exitCode).toBe(0);
		const firstOut = parseStrictHookOutput(first.stdout);
		expect(firstOut.injectSteps).toEqual([
			{ systemMessage: { systemMessage: SETUP_INSTRUCTION } },
		]);

		const second = await runCli(
			["hook", "agy-pre-invocation", "--config", configPath, "--state-dir", stateDir],
			JSON.stringify({
				invocationNum: 0,
				conversationId: "conv-setup",
				lastUserInput: "second message",
				initialNumSteps: 2,
			}),
		);
		expect(second.exitCode).toBe(0);
		expect(parseStrictHookOutput(second.stdout)).toEqual({
			injectSteps: [],
			terminationBehavior: "",
		});
	});

	test("configured state injects scoped index once, records input for MCP save, and delivers lint notice once", async () => {
		const root = await makeTempDir();
		const configPath = join(root, "holocron.json");
		const stateDir = join(root, "state");
		const dataDir = join(root, "memory");
		await seedMemory(dataDir);
		await saveConfig(dataDir, configPath);

		const prompt = "note this bug #pof always verify ids";
		const first = await runCli(
			["hook", "agy-pre-invocation", "--config", configPath, "--state-dir", stateDir],
			JSON.stringify({
				invocationNum: 0,
				conversationId: "conv-full",
				lastUserInput: prompt,
				initialNumSteps: 0,
			}),
		);
		expect(first.exitCode).toBe(0);
		const firstOut = parseStrictHookOutput(first.stdout);
		expect(firstOut.injectSteps.length).toBe(1);
		const indexText = firstOut.injectSteps[0].systemMessage.systemMessage;
		expect(indexText).toContain("# holocron");
		expect(indexText.indexOf("Pof bug note")).toBeLessThan(indexText.indexOf("Alpha unrelated"));

		// Second turn returns no-op (index already injected).
		const second = await runCli(
			["hook", "agy-pre-invocation", "--config", configPath, "--state-dir", stateDir],
			JSON.stringify({
				invocationNum: 0,
				conversationId: "conv-full",
				lastUserInput: "follow-up question",
				initialNumSteps: 4,
			}),
		);
		expect(second.exitCode).toBe(0);
		expect(parseStrictHookOutput(second.stdout)).toEqual({
			injectSteps: [],
			terminationBehavior: "",
		});

		// Introduce a lint problem (document note missing frontmatter description).
		await writeFile(join(dataDir, "no-description.md"), "# Note without description\n", "utf8");

		// Subsequent MCP holocron_save uses the quote recorded by the hook and triggers maintain().
		const mcp = Bun.spawn(
			["bun", MCP_ENTRY, "--config", configPath, "--state-dir", stateDir],
			{
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				env: cleanEnv(),
			},
		);
		mcp.stdin.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: SAVE_TOOL,
					arguments: {
						quote: prompt,
						file: "KNOWLEDGE",
						entry: `### Verify IDs\n- **Date**: ${TODAY}\n- **Scope**: pof\n- **Category**: pitfall\n- **Decision**: Always verify IDs before mutating.`,
					},
				},
			})}\n`,
		);
		mcp.stdin.end();
		const [mcpExit, mcpStdout] = await Promise.all([mcp.exited, new Response(mcp.stdout).text()]);
		expect(mcpExit).toBe(0);
		const mcpResp = JSON.parse(mcpStdout.trim()) as JsonRpcResponse;
		const mcpResult = mcpResp.result as { content: { type: string; text: string }[]; isError?: boolean };
		expect(mcpResult.isError).toBeUndefined();
		expect(mcpResult.content[0].text).toBe("holocron · ajouté à KNOWLEDGE.md · Verify IDs");

		// Next invocationNum: 0 injects the lint notice once.
		const lintTurn = await runCli(
			["hook", "agy-pre-invocation", "--config", configPath, "--state-dir", stateDir],
			JSON.stringify({
				invocationNum: 0,
				conversationId: "conv-full",
				lastUserInput: "next turn",
				initialNumSteps: 8,
			}),
		);
		expect(lintTurn.exitCode).toBe(0);
		const lintOut = parseStrictHookOutput(lintTurn.stdout);
		expect(lintOut.injectSteps.length).toBe(1);
		expect(lintOut.injectSteps[0].systemMessage.systemMessage).toContain("holocron_lint");
		expect(lintOut.injectSteps[0].systemMessage.systemMessage).toContain("problem(s)");

		// Following turn is cleared (no-op).
		const clearedTurn = await runCli(
			["hook", "agy-pre-invocation", "--config", configPath, "--state-dir", stateDir],
			JSON.stringify({
				invocationNum: 0,
				conversationId: "conv-full",
				lastUserInput: "another turn",
				initialNumSteps: 10,
			}),
		);
		expect(clearedTurn.exitCode).toBe(0);
		expect(parseStrictHookOutput(clearedTurn.stdout)).toEqual({
			injectSteps: [],
			terminationBehavior: "",
		});
	});

	test("malformed JSON stdin fails open with strict no-op output", async () => {
		const root = await makeTempDir();
		const res = await runCli(
			[
				"hook",
				"agy-pre-invocation",
				"--config",
				join(root, "holocron.json"),
				"--state-dir",
				join(root, "state"),
			],
			"{broken json",
		);
		expect(res.exitCode).toBe(0);
		expect(parseStrictHookOutput(res.stdout)).toEqual({
			injectSteps: [],
			terminationBehavior: "",
		});
	});
});
