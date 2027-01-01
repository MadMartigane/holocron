import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { loadConfig, writeConfig } from "../../src/core/config.ts";
import {
	REFUSAL_NOT_MAIN,
	REFUSAL_PROVENANCE,
	setupConfirmationRefusal,
} from "../../src/core/provenance.ts";
import { withTempMemory } from "../helpers/temp-memory.ts";

// End-to-end tests of the stable CLI transport (src/cli.ts): the standalone
// lint form (report text and exit codes 0/1/2) and the newline-delimited JSON
// RPC form (every operation, malformed requests, error recovery, response
// correlation). Every memory and configuration path is a temporary directory.

const CLI_PATH = join(import.meta.dir, "..", "..", "src", "cli.ts");
const TODAY = "2026-11-25";
const FORMAT = "---\nholocron-format: 1\n---\n";

interface CliResult {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

function runCli(args: readonly string[]): CliResult {
	const result = spawnSync(process.execPath, [CLI_PATH, ...args], {
		encoding: "utf8",
	});
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}

/** A newline-delimited JSON RPC client over the spawned transport. */
class RpcClient {
	private readonly proc: ChildProcess;
	private readonly stdin: NodeJS.WritableStream;
	private readonly lines: AsyncIterator<string>;
	private stderrText = "";
	/** Raw stdout lines received so far; each one must be a JSON protocol message. */
	readonly stdoutLines: string[] = [];

	private constructor(
		proc: ChildProcess,
		stdin: NodeJS.WritableStream,
		lines: AsyncIterator<string>,
		stderr: NodeJS.ReadableStream,
	) {
		this.proc = proc;
		this.stdin = stdin;
		this.lines = lines;
		stderr.on("data", (chunk: Buffer) => {
			this.stderrText += chunk.toString();
		});
	}

	static async start(configPath: string): Promise<RpcClient> {
		const proc = spawn(
			process.execPath,
			[CLI_PATH, "rpc", "--config", configPath],
			{ stdio: ["pipe", "pipe", "pipe"] },
		);
		const { stdin, stdout, stderr } = proc;
		if (stdin === null || stdout === null || stderr === null) {
			throw new Error("expected piped stdio");
		}
		const rl = createInterface({ input: stdout });
		const client = new RpcClient(
			proc,
			stdin,
			rl[Symbol.asyncIterator](),
			stderr,
		);
		rl.on("line", (line) => {
			client.stdoutLines.push(line);
		});
		return client;
	}

	/** Sends one request line and returns the next response line parsed. */
	async request(
		message: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		return this.exchange(`${JSON.stringify(message)}\n`);
	}

	/** Sends one raw line (for malformed requests) and reads the response. */
	async exchange(line: string): Promise<Record<string, unknown>> {
		this.stdin.write(line);
		const { value, done } = await this.lines.next();
		if (done || value === undefined) {
			throw new Error("rpc transport closed unexpectedly");
		}
		return JSON.parse(value) as Record<string, unknown>;
	}

	/** The stderr text received so far. */
	get stderr(): string {
		return this.stderrText;
	}

	/** Waits until the stderr text contains `needle`; throws on timeout. */
	async waitForStderr(needle: string, timeoutMs = 5000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (!this.stderrText.includes(needle)) {
			if (Date.now() >= deadline) {
				throw new Error(
					`timed out waiting for stderr to contain ${JSON.stringify(needle)}; stderr so far: ${JSON.stringify(this.stderrText)}`,
				);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
	}

	/** Ends stdin and waits for the transport to exit. */
	async close(): Promise<{ code: number | null; stderr: string }> {
		this.stdin.end();
		const proc = this.proc;
		const code =
			proc.exitCode ??
			(await new Promise<number | null>((resolve) => {
				proc.once("exit", (exitCode) => resolve(exitCode));
			}));
		return { code, stderr: this.stderrText };
	}
}

/**
 * Proves stdout protocol purity: every raw stdout line of the transport is
 * one parseable JSON protocol message correlated by id (JSON.parse throws on
 * any non-JSON line, failing the test).
 */
function expectProtocolPure(lines: readonly string[]): void {
	expect(lines.length).toBeGreaterThan(0);
	for (const line of lines) {
		const parsed: unknown = JSON.parse(line);
		expect(typeof parsed).toBe("object");
		expect(parsed).not.toBeNull();
		const record = parsed as Record<string, unknown>;
		expect("id" in record).toBe(true);
		expect("result" in record || "error" in record).toBe(true);
	}
}

/** Runs `run` with an isolated memory directory and configuration path. */
async function withCliDirs(
	run: (dirs: { memoryDir: string; configPath: string }) => Promise<void>,
): Promise<void> {
	await withTempMemory(async (memoryDir) => {
		await withTempMemory(async (configDir) => {
			await run({ memoryDir, configPath: join(configDir, "holocron.json") });
		});
	});
}

function mainContext(inputs: readonly string[]) {
	return { kind: "main", sessionId: "e2e-1", inputs };
}

describe("holocron cli lint", () => {
	test("missing arguments exit 2 with usage on stderr", () => {
		const result = runCli(["lint"]);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("usage: bun src/cli.ts lint <dataDir>");
	});

	test("an unknown command exits 2 with usage on stderr", () => {
		const result = runCli(["teleport"]);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("usage:");
	});

	test("a clean memory exits 0 with the reference report", async () => {
		await withTempMemory(async (directory) => {
			await writeFile(
				join(directory, "KNOWLEDGE.md"),
				`${FORMAT}# KNOWLEDGE\n\n## Entries\n\n### Topic\n- **Decision**: Keep\n- **Date**: ${TODAY}\n`,
				"utf8",
			);
			const result = runCli(["lint", directory]);
			expect(result.status).toBe(0);
			expect(result.stdout).toBe(
				[
					"repaired:",
					"none",
					"needs decision:",
					"none",
					"holocron lint: 0 repaired, 0 need a decision, 1 file(s) checked.",
					"",
				].join("\n"),
			);
		});
	});

	test("a memory with problems exits 1 with the findings", async () => {
		await withTempMemory(async (directory) => {
			await writeFile(
				join(directory, "KNOWLEDGE.md"),
				`${FORMAT}# KNOWLEDGE\n\n## Entries\n\n### Bad\n- **Decision**: x\n- **Date**: ${TODAY}\n- **Category**: rule\n`,
				"utf8",
			);
			const result = runCli(["lint", directory]);
			expect(result.status).toBe(1);
			expect(result.stdout).toContain("needs decision:");
			expect(result.stdout).toContain("HL4");
			expect(result.stdout).toContain("1 need a decision");
		});
	});

	test("a certain repair is applied and the exit code stays 0", async () => {
		await withTempMemory(async (directory) => {
			const path = join(directory, "KNOWLEDGE.md");
			await writeFile(
				path,
				`# KNOWLEDGE\n\n## Entries\n\n### Topic\n- **Decision**: Keep\n- **Date**: ${TODAY}\n`,
				"utf8",
			);
			const result = runCli(["lint", directory]);
			expect(result.status).toBe(0);
			expect(result.stdout).toContain("repaired:");
			expect(result.stdout).toContain("1 repaired");
			expect(await readFile(path, "utf8")).toContain("holocron-format: 1");
		});
	});
});

describe("holocron cli rpc", () => {
	test("a missing --config exits 2 with usage on stderr", () => {
		const result = runCli(["rpc"]);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("bun src/cli.ts rpc --config <path>");
		expect(result.stderr).toContain("usage:");
	});

	test("a --config without a value exits 2", () => {
		const result = runCli(["rpc", "--config"]);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("usage:");
	});

	test("the transport serves every operation and recovers from errors", async () => {
		await withCliDirs(async ({ memoryDir, configPath }) => {
			const client = await RpcClient.start(configPath);
			try {
				// index before setup: the unset problem is an error response.
				const unset = await client.request({
					id: "1",
					method: "index",
					params: { prompt: "bonjour" },
				});
				expect(unset.id).toBe("1");
				expect(unset.error).toContain("no memory directory is configured");

				// setup: the path typed as a whole token in the user inputs.
				const setup = await client.request({
					id: "2",
					method: "setup",
					params: {
						context: mainContext([`crée le dossier ${memoryDir}`]),
						path: memoryDir,
					},
				});
				expect(setup.id).toBe("2");
				expect(setup.result).toEqual({
					status: "configured",
					receipt: `holocron · dossier mémoire : ${memoryDir}`,
					dataDir: memoryDir,
				});
				expect(await loadConfig(configPath)).toEqual({ dataDir: memoryDir });

				// save
				const save = await client.request({
					id: "3",
					method: "save",
					params: {
						context: mainContext(["sauvegarde ce fait"]),
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						entry: `### Topic\n- **Decision**: Keep\n- **Date**: ${TODAY}`,
					},
				});
				expect(save.id).toBe("3");
				expect(save.result).toEqual({
					receipt: "holocron · ajouté à KNOWLEDGE.md · Topic",
				});
				expect(
					await readFile(join(memoryDir, "KNOWLEDGE.md"), "utf8"),
				).toContain("### Topic");

				// a subagent write is refused
				const subagent = await client.request({
					id: "4",
					method: "save",
					params: {
						context: {
							kind: "subagent",
							sessionId: "e2e-2",
							inputs: ["sauvegarde ce fait"],
						},
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						entry: `### Other\n- **Decision**: x\n- **Date**: ${TODAY}`,
					},
				});
				expect(subagent.id).toBe("4");
				expect(subagent.error).toBe(REFUSAL_NOT_MAIN);

				// a quote absent from the user inputs is refused
				const badProvenance = await client.request({
					id: "5",
					method: "save",
					params: {
						context: mainContext(["autre chose"]),
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						entry: `### Other\n- **Decision**: x\n- **Date**: ${TODAY}`,
					},
				});
				expect(badProvenance.id).toBe("5");
				expect(badProvenance.error).toBe(REFUSAL_PROVENANCE);

				// edit
				const edit = await client.request({
					id: "6",
					method: "edit",
					params: {
						context: mainContext(["modifie ce fait"]),
						quote: "modifie ce fait",
						file: "KNOWLEDGE",
						heading: "### Topic",
						entry: `### Topic\n- **Decision**: Changed\n- **Date**: ${TODAY}`,
					},
				});
				expect(edit.id).toBe("6");
				expect(edit.result).toEqual({
					receipt: "holocron · remplacé dans KNOWLEDGE.md · Topic → Topic",
				});

				// forget an entry
				const forget = await client.request({
					id: "7",
					method: "forget",
					params: {
						context: mainContext(["oublie ce fait"]),
						quote: "oublie ce fait",
						file: "KNOWLEDGE",
						heading: "### Topic",
					},
				});
				expect(forget.id).toBe("7");
				expect(forget.result).toEqual({
					receipt: "holocron · supprimé de KNOWLEDGE.md · Topic",
				});

				// a traversal note is refused
				const traversal = await client.request({
					id: "8",
					method: "forget",
					params: {
						context: mainContext(["oublie cette note"]),
						quote: "oublie cette note",
						note: "../outside.md",
					},
				});
				expect(traversal.id).toBe("8");
				expect(traversal.error).toContain(
					"is not a document note of the memory directory.",
				);

				// Drain the queued post-write maintenance before creating the
				// note fixture directly: the RPC lint path awaits the write
				// queue, so once this response arrives every earlier queued
				// maintenance has settled and none can observe notes/note.md
				// while the test writes it outside the queue.
				const drain = await client.request({
					id: "drain",
					method: "lint",
				});
				expect(drain.id).toBe("drain");
				expect((drain.result as { report: string }).report).toContain(
					"holocron lint: 0 repaired, 0 need a decision, 1 file(s) checked.",
				);

				// forget a document note
				await mkdir(join(memoryDir, "notes"), { recursive: true });
				await writeFile(
					join(memoryDir, "notes", "note.md"),
					`${FORMAT}description: a note\ntype: reference\n# Note\n`,
					"utf8",
				);
				const forgetNote = await client.request({
					id: "9",
					method: "forget",
					params: {
						context: mainContext(["oublie cette note"]),
						quote: "oublie cette note",
						note: "notes/note.md",
					},
				});
				expect(forgetNote.id).toBe("9");
				expect(forgetNote.result).toEqual({
					receipt: "holocron · supprimé · notes/note.md",
				});

				// lint
				const lint = await client.request({ id: "10", method: "lint" });
				expect(lint.id).toBe("10");
				expect((lint.result as { report: string }).report).toContain(
					"holocron lint:",
				);

				// index
				const index = await client.request({
					id: "11",
					method: "index",
					params: { prompt: "bonjour" },
				});
				expect(index.id).toBe("11");
				expect((index.result as { index: string }).index).toContain(
					"# holocron",
				);

				// a malformed JSON line gets an error response with a null id
				const malformed = await client.exchange("not json{\n");
				expect(malformed.id).toBeNull();
				expect(malformed.error).toContain("malformed JSON request.");

				// an unknown method is an error correlated by id
				const unknown = await client.request({
					id: "13",
					method: "teleport",
				});
				expect(unknown.id).toBe("13");
				expect(unknown.error).toContain("unknown method");

				// missing params are an operation error
				const missing = await client.request({ id: "14", method: "save" });
				expect(missing.id).toBe("14");
				expect(missing.error).toContain("context");

				// the transport kept serving after every error
				const after = await client.request({
					id: "15",
					method: "index",
					params: { prompt: "encore" },
				});
				expect(after.id).toBe("15");
				expect(after.result).toBeDefined();
			} finally {
				// Close the transport first: if an assertion below throws, the
				// spawned process is already cleaned up and cannot leak or hang.
				const { code, stderr } = await client.close();
				expectProtocolPure(client.stdoutLines);
				expect(code).toBe(0);
				expect(stderr).toBe("");
			}
		});
	});

	test("setup returns a warning, refuses replay, then accepts a new affirmation", async () => {
		await withCliDirs(async ({ memoryDir, configPath }) => {
			await writeConfig(configPath, memoryDir);
			const client = await RpcClient.start(configPath);
			try {
				const newDir = join(memoryDir, "new-memory");
				const inputs = [`change to ${newDir}`];
				const warning = await client.request({
					id: "warning",
					method: "setup",
					params: { context: mainContext(inputs), path: newDir },
				});
				expect(warning.error).toBeUndefined();
				expect(warning.result).toMatchObject({
					status: "confirmationRequired",
					dataDir: newDir,
					currentDataDir: memoryDir,
				});
				expect(await loadConfig(configPath)).toEqual({ dataDir: memoryDir });
				const replay = await client.request({
					id: "replay",
					method: "setup",
					params: {
						context: mainContext(inputs),
						path: newDir,
						confirm: "oui",
					},
				});
				expect(replay.error).toBe(setupConfirmationRefusal());
				expect(await loadConfig(configPath)).toEqual({ dataDir: memoryDir });
				const confirmed = await client.request({
					id: "confirmed",
					method: "setup",
					params: {
						context: mainContext([...inputs, "oui"]),
						path: newDir,
						confirm: "oui",
					},
				});
				expect(confirmed.result).toEqual({
					status: "configured",
					receipt: `holocron · dossier mémoire : ${newDir}`,
					dataDir: newDir,
				});
				expect(await loadConfig(configPath)).toEqual({ dataDir: newDir });
			} finally {
				const { code } = await client.close();
				expect(code).toBe(0);
			}
		});
	});

	test("a post-write lint notice goes to stderr; stdout stays protocol-pure", async () => {
		await withCliDirs(async ({ memoryDir, configPath }) => {
			// A persistent HL4 problem: the category is outside the known values.
			await writeFile(
				join(memoryDir, "KNOWLEDGE.md"),
				`${FORMAT}# KNOWLEDGE\n\n## Entries\n\n### Bad\n- **Decision**: x\n- **Date**: ${TODAY}\n- **Category**: rule\n`,
				"utf8",
			);
			await writeConfig(configPath, memoryDir);
			const client = await RpcClient.start(configPath);
			try {
				const save = await client.request({
					id: "save-1",
					method: "save",
					params: {
						context: mainContext(["sauvegarde ce fait"]),
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						entry: `### Good\n- **Decision**: y\n- **Date**: ${TODAY}`,
					},
				});
				expect(save.id).toBe("save-1");
				expect(save.result).toEqual({
					receipt: "holocron · ajouté à KNOWLEDGE.md · Good",
				});
				// The queued maintenance reports the persistent problem once.
				await client.waitForStderr(
					`the lint found 1 problem(s) in ${memoryDir}`,
				);
				expect(client.stderr).toContain(
					`[lint] holocron: the lint found 1 problem(s) in ${memoryDir}. Tell the user in one line to run lint.`,
				);
				expectProtocolPure(client.stdoutLines);
			} finally {
				const { code } = await client.close();
				expect(code).toBe(0);
			}
		});
	});

	test("a maintenance failure after a write goes to stderr; stdout stays protocol-pure", async () => {
		await withCliDirs(async ({ memoryDir, configPath }) => {
			await writeConfig(configPath, memoryDir);
			// A directory named INDEX.md makes the INDEX rebuild fail: the
			// save itself succeeds, but the queued maintenance rejects.
			await mkdir(join(memoryDir, "INDEX.md"));
			const client = await RpcClient.start(configPath);
			try {
				const save = await client.request({
					id: "save-2",
					method: "save",
					params: {
						context: mainContext(["sauvegarde ce fait"]),
						quote: "sauvegarde ce fait",
						file: "KNOWLEDGE",
						entry: `### Good\n- **Decision**: y\n- **Date**: ${TODAY}`,
					},
				});
				expect(save.id).toBe("save-2");
				expect(save.result).toEqual({
					receipt: "holocron · ajouté à KNOWLEDGE.md · Good",
				});
				await client.waitForStderr("maintenance after the write failed");
				expect(client.stderr).toContain(
					"[lint] holocron: maintenance after the write failed:",
				);
				expectProtocolPure(client.stdoutLines);
			} finally {
				const { code } = await client.close();
				expect(code).toBe(0);
			}
		});
	});
});
