import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	EDIT_TOOL,
	FORGET_TOOL,
	LINT_TOOL,
	ProvenanceStore,
	REFUSAL_NOT_MAIN,
	REFUSAL_PROVENANCE,
	SAVE_TOOL,
	SETUP_TOOL,
} from "../src/index.ts";
import type { JsonRpcResponse } from "../src/mcp.ts";

const MCP_ENTRY = resolve(import.meta.dir, "../src/mcp.ts");
const TODAY = "2026-11-25";
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "holocron-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) await rm(dir, { recursive: true, force: true });
	}
});

interface McpClient {
	sendRaw(line: string): void;
	send(message: Record<string, unknown>): void;
	nextResponse(): Promise<JsonRpcResponse>;
	request(id: number | string, method: string, params?: Record<string, unknown>): Promise<JsonRpcResponse>;
	close(): Promise<{ exitCode: number; stderr: string }>;
}

function spawnMcp(
	args: readonly string[],
	envOverrides: Record<string, string | undefined> = {},
): McpClient {
	const env: Record<string, string | undefined> = { ...process.env, ...envOverrides };
	const proc = Bun.spawn(["bun", MCP_ENTRY, ...args], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		env,
	});

	const decoder = new TextDecoder();
	const reader = proc.stdout.getReader();
	let buffer = "";
	const queuedLines: string[] = [];

	async function nextLine(): Promise<string> {
		while (queuedLines.length === 0) {
			const { value, done } = await reader.read();
			if (done) {
				if (buffer.trim().length > 0) {
					const last = buffer.trim();
					buffer = "";
					return last;
				}
				throw new Error("MCP stdout closed before response arrived");
			}
			buffer += decoder.decode(value, { stream: true });
			let newlineIndex = buffer.indexOf("\n");
			while (newlineIndex !== -1) {
				const line = buffer.slice(0, newlineIndex).trim();
				buffer = buffer.slice(newlineIndex + 1);
				if (line.length > 0) queuedLines.push(line);
				newlineIndex = buffer.indexOf("\n");
			}
		}
		return queuedLines.shift()!;
	}

	function sendRaw(line: string): void {
		proc.stdin.write(`${line}\n`);
		proc.stdin.flush();
	}

	function send(message: Record<string, unknown>): void {
		sendRaw(JSON.stringify(message));
	}

	async function nextResponse(): Promise<JsonRpcResponse> {
		const line = await nextLine();
		return JSON.parse(line) as JsonRpcResponse;
	}

	async function request(
		id: number | string,
		method: string,
		params?: Record<string, unknown>,
	): Promise<JsonRpcResponse> {
		send(params !== undefined ? { jsonrpc: "2.0", id, method, params } : { jsonrpc: "2.0", id, method });
		return await nextResponse();
	}

	async function close(): Promise<{ exitCode: number; stderr: string }> {
		proc.stdin.end();
		const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		return { exitCode, stderr };
	}

	return { sendRaw, send, nextResponse, request, close };
}

function toolResult(response: JsonRpcResponse): { text: string; isError: boolean } {
	const result = response.result as { content: { type: string; text: string }[]; isError?: boolean };
	expect(Array.isArray(result.content)).toBe(true);
	expect(result.content.length).toBeGreaterThanOrEqual(1);
	expect(result.content[0].type).toBe("text");
	return { text: result.content[0].text, isError: result.isError === true };
}

describe("holocron MCP stdio server", () => {
	test("handles initialize, notification, ping, tools/list, unknown method, and parse error", async () => {
		const root = await makeTempDir();
		const configPath = join(root, "holocron.json");
		const stateDir = join(root, "state");
		const client = spawnMcp(["--config", configPath, "--state-dir", stateDir]);

		try {
			const init = await client.request(1, "initialize", {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "test-client", version: "0.0.1" },
			});
			expect(init).toEqual({
				jsonrpc: "2.0",
				id: 1,
				result: {
					protocolVersion: "2025-03-26",
					capabilities: { tools: {} },
					serverInfo: { name: "holocron", version: "0.1.0" },
				},
			});

			// Notification must produce no reply; the next response must be for ping (id: 2).
			client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
			const ping = await client.request(2, "ping");
			expect(ping).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

			const list = await client.request(3, "tools/list");
			const tools = (list.result as { tools: { name: string; inputSchema: Record<string, unknown> }[] }).tools;
			expect(tools.map(t => t.name)).toEqual([SAVE_TOOL, EDIT_TOOL, FORGET_TOOL, SETUP_TOOL, LINT_TOOL]);

			const byName = new Map(tools.map(t => [t.name, t.inputSchema]));
			expect(byName.get(SAVE_TOOL)?.required).toEqual(["quote", "file", "entry"]);
			expect((byName.get(SAVE_TOOL)?.properties as Record<string, { enum?: string[] }>).file.enum).toEqual([
				"KNOWLEDGE",
				"TODO",
				"GLOSSARY",
			]);
			expect(byName.get(EDIT_TOOL)?.required).toEqual(["quote", "file", "heading", "entry"]);
			expect((byName.get(EDIT_TOOL)?.properties as Record<string, { enum?: string[] }>).file.enum).toEqual([
				"KNOWLEDGE",
				"TODO",
			]);
			expect(byName.get(FORGET_TOOL)?.required).toEqual(["quote"]);
			expect(byName.get(SETUP_TOOL)?.required).toEqual(["dataDir"]);
			expect(byName.get(LINT_TOOL)?.properties).toEqual({});

			const unknown = await client.request(4, "does/not/exist");
			expect(unknown).toEqual({
				jsonrpc: "2.0",
				id: 4,
				error: { code: -32601, message: "Method not found: does/not/exist" },
			});

			client.sendRaw("{not valid json");
			const parseErr = await client.nextResponse();
			expect(parseErr).toEqual({
				jsonrpc: "2.0",
				id: null,
				error: { code: -32700, message: "Parse error" },
			});
		} finally {
			const { exitCode, stderr } = await client.close();
			expect(exitCode).toBe(0);
			expect(stderr).toBe("");
		}
	});

	test("full setup, save, edit, forget (entry & note), and lint workflow with provenance checks", async () => {
		const root = await makeTempDir();
		const configPath = join(root, "holocron.json");
		const stateDir = join(root, "state");
		const dataDir = join(root, "memory");
		const store = new ProvenanceStore(stateDir);
		const client = spawnMcp(["--config", configPath, "--state-dir", stateDir], {
			HOLOCRON_SESSION_ID: "conv-mcp",
		});

		try {
			// Setup refused before user mentions the directory.
			const setupRefused = toolResult(
				await client.request(1, "tools/call", {
					name: SETUP_TOOL,
					arguments: { dataDir },
				}),
			);
			expect(setupRefused.isError).toBe(true);
			expect(setupRefused.text).toContain("must be typed as a whole word");

			// Record setup message and retry.
			await store.recordUserInput("conv-mcp", `Put my holocron memory in ${dataDir}`);
			const setupOk = toolResult(
				await client.request(2, "tools/call", {
					name: SETUP_TOOL,
					arguments: { dataDir },
				}),
			);
			expect(setupOk.isError).toBe(false);
			expect(setupOk.text).toBe(`holocron · dossier mémoire : ${dataDir}`);
			expect((await stat(dataDir)).isDirectory()).toBe(true);
			expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ dataDir });

			// Save refused without quote argument.
			const missingQuote = toolResult(
				await client.request(3, "tools/call", {
					name: SAVE_TOOL,
					arguments: { file: "KNOWLEDGE", entry: "### Test" },
				}),
			);
			expect(missingQuote.isError).toBe(true);
			expect(missingQuote.text).toContain('invalid argument "quote"');

			// Save refused with unrecorded quote.
			const badQuote = toolResult(
				await client.request(4, "tools/call", {
					name: SAVE_TOOL,
					arguments: {
						quote: "note this unrecorded fact",
						file: "KNOWLEDGE",
						entry: `### Zero deps\n- **Date**: ${TODAY}\n- **Scope**: core\n- **Category**: decision\n- **Decision**: Keep holocron dependency-free.`,
					},
				}),
			);
			expect(badQuote.isError).toBe(true);
			expect(badQuote.text).toBe(REFUSAL_PROVENANCE);

			// Save KNOWLEDGE entry.
			const quoteKnowledge = "note that holocron stays dependency-free";
			await store.recordUserInput("conv-mcp", quoteKnowledge);
			const saveKnowledge = toolResult(
				await client.request(5, "tools/call", {
					name: SAVE_TOOL,
					arguments: {
						quote: quoteKnowledge,
						file: "KNOWLEDGE",
						entry: `### Zero deps\n- **Date**: ${TODAY}\n- **Scope**: core\n- **Category**: decision\n- **Decision**: Keep holocron dependency-free.`,
					},
				}),
			);
			expect(saveKnowledge.isError).toBe(false);
			expect(saveKnowledge.text).toBe("holocron · ajouté à KNOWLEDGE.md · Zero deps");

			// Save TODO entry.
			const quoteTodo = "add todo to benchmark startup";
			await store.recordUserInput("conv-mcp", quoteTodo);
			const saveTodo = toolResult(
				await client.request(6, "tools/call", {
					name: SAVE_TOOL,
					arguments: {
						quote: quoteTodo,
						file: "TODO",
						section: "## Sujets",
						entry: `### Benchmark startup\n- **Date**: ${TODAY}\n- Measure Bun cold start.`,
					},
				}),
			);
			expect(saveTodo.isError).toBe(false);
			expect(saveTodo.text).toBe("holocron · ajouté à TODO.md · Benchmark startup");

			// Save GLOSSARY row.
			const quoteGlossary = "note glossary entry for holocron";
			await store.recordUserInput("conv-mcp", quoteGlossary);
			const saveGlossary = toolResult(
				await client.request(7, "tools/call", {
					name: SAVE_TOOL,
					arguments: {
						quote: quoteGlossary,
						file: "GLOSSARY",
						entry: "| Holocron | Local Markdown memory |",
					},
				}),
			);
			expect(saveGlossary.isError).toBe(false);
			expect(saveGlossary.text).toBe("holocron · ajouté à GLOSSARY.md · Holocron | Local Markdown memory |");

			// Edit KNOWLEDGE entry.
			const quoteEdit = "update zero deps decision to Bun stdlib";
			await store.recordUserInput("conv-mcp", quoteEdit);
			const editRes = toolResult(
				await client.request(8, "tools/call", {
					name: EDIT_TOOL,
					arguments: {
						quote: quoteEdit,
						file: "KNOWLEDGE",
						heading: "### Zero deps",
						entry: `### Zero deps (Bun)\n- **Date**: ${TODAY}\n- **Scope**: core\n- **Category**: decision\n- **Decision**: Use only Node/Bun built-ins.`,
					},
				}),
			);
			expect(editRes.isError).toBe(false);
			expect(editRes.text).toBe("holocron · remplacé dans KNOWLEDGE.md · Zero deps → Zero deps (Bun)");

			// Forget TODO entry.
			const quoteForgetEntry = "forget the benchmark startup todo";
			await store.recordUserInput("conv-mcp", quoteForgetEntry);
			const forgetEntry = toolResult(
				await client.request(9, "tools/call", {
					name: FORGET_TOOL,
					arguments: {
						quote: quoteForgetEntry,
						file: "TODO",
						heading: "### Benchmark startup",
					},
				}),
			);
			expect(forgetEntry.isError).toBe(false);
			expect(forgetEntry.text).toBe("holocron · supprimé de TODO.md · Benchmark startup");

			// Create and forget a document note.
			const notesDir = join(dataDir, "notes");
			await mkdir(notesDir, { recursive: true });
			const noteFile = join(notesDir, "guide.md");
			await writeFile(noteFile, "---\ndescription: Short guide\ntype: guide\n---\n\n# Guide\n", "utf8");
			const quoteForgetNote = "delete notes/guide.md";
			await store.recordUserInput("conv-mcp", quoteForgetNote);
			const forgetNote = toolResult(
				await client.request(10, "tools/call", {
					name: FORGET_TOOL,
					arguments: {
						quote: quoteForgetNote,
						note: "notes/guide.md",
					},
				}),
			);
			expect(forgetNote.isError).toBe(false);
			expect(forgetNote.text).toBe("holocron · supprimé · notes/guide.md");
			await expect(stat(noteFile)).rejects.toThrow();

			// Lint report format.
			const lintRes = toolResult(
				await client.request(11, "tools/call", {
					name: LINT_TOOL,
					arguments: {},
				}),
			);
			expect(lintRes.isError).toBe(false);
			expect(lintRes.text).toContain("repaired:");
			expect(lintRes.text).toContain("needs decision:");
			expect(lintRes.text).toContain("0 need a decision");
		} finally {
			const { exitCode, stderr } = await client.close();
			expect(exitCode).toBe(0);
			expect(stderr).toBe("");
		}
	});

	test("HOLOCRON_ALLOW_WRITES=0 refuses writes with REFUSAL_NOT_MAIN", async () => {
		const root = await makeTempDir();
		const configPath = join(root, "holocron.json");
		const stateDir = join(root, "state");
		const dataDir = join(root, "memory");
		await mkdir(dataDir, { recursive: true });
		await writeFile(configPath, `${JSON.stringify({ dataDir })}\n`, "utf8");

		const store = new ProvenanceStore(stateDir);
		await store.recordUserInput("sub", "note that subagents never write");

		const client = spawnMcp(["--config", configPath, "--state-dir", stateDir], {
			HOLOCRON_ALLOW_WRITES: "0",
			HOLOCRON_SESSION_ID: "sub",
		});

		try {
			const saveRes = toolResult(
				await client.request(1, "tools/call", {
					name: SAVE_TOOL,
					arguments: {
						quote: "note that subagents never write",
						file: "KNOWLEDGE",
						entry: `### Subagent rule\n- **Date**: ${TODAY}\n- **Scope**: all\n- **Category**: behaviour\n- **Decision**: Refuse writes.`,
					},
				}),
			);
			expect(saveRes.isError).toBe(true);
			expect(saveRes.text).toBe(REFUSAL_NOT_MAIN);

			const setupRes = toolResult(
				await client.request(2, "tools/call", {
					name: SETUP_TOOL,
					arguments: { dataDir },
				}),
			);
			expect(setupRes.isError).toBe(true);
			expect(setupRes.text).toBe(REFUSAL_NOT_MAIN);
		} finally {
			const { exitCode } = await client.close();
			expect(exitCode).toBe(0);
		}
	});
});
