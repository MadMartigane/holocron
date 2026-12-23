import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	dataDirStatus,
	loadConfig,
	notePath,
	resolveSetupPath,
	writeConfig,
} from "../../src/core/config.ts";
import { withTempMemory } from "../helpers/temp-memory.ts";

// Ported from the reference configuration and path handling
// (index.ts:318-353 loadConfig/dataDirStatus, 675-697 notePath) and the setup
// path handling (index.ts:1200-1215). The harness-specific configuration
// location is passed in instead of the OMP constant.

describe("holocron configuration", () => {
	test("a missing configuration file is unset", async () => {
		await withTempMemory(async (directory) => {
			expect(await loadConfig(join(directory, "holocron.json"))).toBeNull();
		});
	});

	test("an unreadable configuration file is invalid", async () => {
		await withTempMemory(async (directory) => {
			// A directory cannot be read as a file.
			expect(await loadConfig(directory)).toBe("invalid");
		});
	});

	test("malformed JSON is invalid", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			await writeFile(configPath, "not json{", "utf8");
			expect(await loadConfig(configPath)).toBe("invalid");
		});
	});

	test("a configuration without dataDir is invalid", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			await writeFile(configPath, "{}", "utf8");
			expect(await loadConfig(configPath)).toBe("invalid");
		});
	});

	test("a relative dataDir is invalid", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			await writeFile(
				configPath,
				JSON.stringify({ dataDir: "relative/path" }),
				"utf8",
			);
			expect(await loadConfig(configPath)).toBe("invalid");
		});
	});

	test("a non-string dataDir is invalid", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			await writeFile(configPath, JSON.stringify({ dataDir: 42 }), "utf8");
			expect(await loadConfig(configPath)).toBe("invalid");
		});
	});

	test("an absolute dataDir is ready", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "holocron.json");
			await writeConfig(configPath, directory);
			expect(await loadConfig(configPath)).toEqual({ dataDir: directory });
		});
	});

	test("writeConfig stores the absolute dataDir as JSON", async () => {
		await withTempMemory(async (directory) => {
			const configPath = join(directory, "nested", "holocron.json");
			await writeConfig(configPath, directory);
			expect(await loadConfig(configPath)).toEqual({ dataDir: directory });
		});
	});
});

describe("holocron data directory status", () => {
	const reference = {
		configPath: "/tmp/holocron-test-config/holocron.json",
		setupOperation: "holocron_setup",
	};

	test("an unset configuration reports the setup operation", async () => {
		expect(await dataDirStatus(null, reference)).toEqual({
			problem: "unset",
			message:
				"holocron: no memory directory is configured. Ask the user for its absolute path, then call holocron_setup.",
		});
	});

	test("an invalid configuration names the configuration file", async () => {
		expect(await dataDirStatus("invalid", reference)).toEqual({
			problem: "invalid",
			message: `holocron: ${reference.configPath} is unreadable or has no absolute "dataDir".`,
		});
	});

	test("a missing directory is reported", async () => {
		await withTempMemory(async (directory) => {
			const missing = join(directory, "does-not-exist");
			expect(await dataDirStatus({ dataDir: missing }, reference)).toEqual({
				problem: "missing",
				message: `holocron: the memory directory ${missing} does not exist.`,
			});
		});
	});

	test("an existing directory is ready", async () => {
		await withTempMemory(async (directory) => {
			expect(await dataDirStatus({ dataDir: directory }, reference)).toEqual({
				dataDir: directory,
			});
		});
	});
});

describe("holocron setup path handling", () => {
	test("an absolute path is resolved", () => {
		expect(resolveSetupPath("/tmp/memory", "/home/user")).toBe("/tmp/memory");
	});

	test("a leading ~ expands to the home directory", () => {
		expect(resolveSetupPath("~/memory", "/home/user")).toBe(
			"/home/user/memory",
		);
		expect(resolveSetupPath("~", "/home/user")).toBe("/home/user");
	});

	test("a relative path is refused", () => {
		expect(() => resolveSetupPath("relative/path", "/home/user")).toThrow(
			"holocron: give an absolute path or a path starting with ~.",
		);
	});

	test("a ~name path is not expanded and is refused", () => {
		expect(() => resolveSetupPath("~other/memory", "/home/user")).toThrow(
			"holocron: give an absolute path or a path starting with ~.",
		);
	});
});

describe("holocron note path containment", () => {
	test("a document note in a subfolder is accepted", async () => {
		await withTempMemory(async (directory) => {
			expect(notePath(directory, "notes/foo.md")).toBe("notes/foo.md");
			expect(notePath(directory, "foo.md")).toBe("foo.md");
			expect(notePath(directory, "./notes/foo.md")).toBe("notes/foo.md");
		});
	});

	test("a traversal out of the memory directory is refused", async () => {
		await withTempMemory(async (directory) => {
			expect(() => notePath(directory, "../outside.md")).toThrow(
				"is not a document note of the memory directory.",
			);
			expect(() => notePath(directory, "notes/../../outside.md")).toThrow(
				"is not a document note of the memory directory.",
			);
		});
	});

	test("an absolute note path is refused", async () => {
		await withTempMemory(async (directory) => {
			expect(() => notePath(directory, "/tmp/elsewhere.md")).toThrow(
				"is not a document note of the memory directory.",
			);
		});
	});

	test("a root memory file or a non-Markdown file is refused", async () => {
		await withTempMemory(async (directory) => {
			for (const note of [
				"KNOWLEDGE.md",
				"TODO.md",
				"GLOSSARY.md",
				"INDEX.md",
				"holocron.json",
				"notes/readme.txt",
				"",
			]) {
				expect(() => notePath(directory, note)).toThrow(
					"is not a document note of the memory directory.",
				);
			}
		});
	});

	test("a note that resolves inside but names a root file is refused", async () => {
		await withTempMemory(async (directory) => {
			await mkdir(join(directory, "sub"), { recursive: true });
			expect(() => notePath(directory, "sub/../KNOWLEDGE.md")).toThrow(
				"is not a document note of the memory directory.",
			);
		});
	});

	test("hidden dotfiles and dot-directories are refused", async () => {
		await withTempMemory(async (directory) => {
			for (const note of [
				".hidden.md",
				".obsidian/secret.md",
				"notes/.draft.md",
				"notes/.private/item.md",
			]) {
				expect(() => notePath(directory, note)).toThrow(
					"is not a document note of the memory directory.",
				);
			}
		});
	});
});
