import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { ConfigState, DataDirStatus } from "./constants.ts";
import { isDirectory, readOptionalFile, writeFileAtomic } from "./fs.ts";
import { nonBlank } from "./text.ts";

export function defaultConfigPath(): string {
	const explicit = nonBlank(process.env.HOLOCRON_CONFIG);
	if (explicit !== undefined) return explicit;
	const xdg = nonBlank(process.env.XDG_CONFIG_HOME) ?? join(homedir(), ".config");
	return join(xdg, "holocron", "holocron.json");
}

export function defaultStateDir(): string {
	const explicit = nonBlank(process.env.HOLOCRON_STATE_DIR);
	if (explicit !== undefined) return explicit;
	const xdg = nonBlank(process.env.XDG_STATE_HOME) ?? join(homedir(), ".local", "state");
	return join(xdg, "holocron");
}

export async function loadConfig(configPath?: string, dataDirOverride?: string): Promise<ConfigState> {
	const override = nonBlank(dataDirOverride) ?? nonBlank(process.env.HOLOCRON_DATA_DIR);
	if (override !== undefined) {
		return isAbsolute(override) ? { dataDir: override } : "invalid";
	}
	const path = configPath ?? defaultConfigPath();
	let raw: string | undefined;
	try {
		raw = await readOptionalFile(path);
	} catch {
		return "invalid";
	}
	if (raw === undefined) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return "invalid";
	}
	const dataDir = typeof parsed === "object" && parsed !== null && "dataDir" in parsed ? parsed.dataDir : undefined;
	return typeof dataDir === "string" && isAbsolute(dataDir) ? { dataDir } : "invalid";
}

export async function saveConfig(dataDir: string, configPath?: string): Promise<void> {
	const path = configPath ?? defaultConfigPath();
	await mkdir(dirname(path), { recursive: true });
	await writeFileAtomic(path, `${JSON.stringify({ dataDir }, null, 2)}\n`);
}

/** The memory directory, or the one problem that stops writes. The `unset` message is the tool error only; `invalid` and `missing` serve the tool error and the notice. */
export async function dataDirStatus(config: ConfigState, configPath?: string): Promise<DataDirStatus> {
	if (config === null) {
		return {
			problem: "unset",
			message: "holocron: no memory directory is configured. Ask the user for its absolute path, then call holocron_setup.",
		};
	}
	if (config === "invalid") {
		const path = configPath ?? defaultConfigPath();
		return { problem: "invalid", message: `holocron: ${path} is unreadable or has no absolute "dataDir".` };
	}
	if (!(await isDirectory(config.dataDir))) {
		return { problem: "missing", message: `holocron: the memory directory ${config.dataDir} does not exist.` };
	}
	return { dataDir: config.dataDir };
}
