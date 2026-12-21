import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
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

export async function configureDataDir(rawPath: string, configPath?: string): Promise<string> {
	const expanded = rawPath.trim().replace(/^~(?=$|\/)/, homedir());
	if (!isAbsolute(expanded)) throw new Error("holocron: give an absolute path or a path starting with ~.");
	const dataDir = resolve(expanded);
	await mkdir(dataDir, { recursive: true });
	await saveConfig(dataDir, configPath);
	return `holocron · dossier mémoire : ${dataDir}`;
}

/** The memory directory, or the one problem that stops writes. The `unset` message is the tool error only; `invalid` and `missing` serve the tool error and the notice. */
export async function dataDirStatus(
	config: ConfigState,
	configPath?: string,
	dataDirOverride?: string,
): Promise<DataDirStatus> {
	if (config === null) {
		return {
			problem: "unset",
			message: "holocron: no memory directory is configured. Ask the user for its absolute path, then call holocron_setup.",
		};
	}
	if (config === "invalid") {
		const argOverride = nonBlank(dataDirOverride);
		if (argOverride !== undefined && !isAbsolute(argOverride)) {
			return { problem: "invalid", message: `holocron: --data-dir "${argOverride}" must be an absolute path.` };
		}
		const envOverride = nonBlank(process.env.HOLOCRON_DATA_DIR);
		if (envOverride !== undefined && !isAbsolute(envOverride)) {
			return { problem: "invalid", message: `holocron: HOLOCRON_DATA_DIR "${envOverride}" must be an absolute path.` };
		}
		const path = configPath ?? defaultConfigPath();
		return { problem: "invalid", message: `holocron: ${path} is unreadable or has no absolute "dataDir".` };
	}
	if (!(await isDirectory(config.dataDir))) {
		return { problem: "missing", message: `holocron: the memory directory ${config.dataDir} does not exist.` };
	}
	return { dataDir: config.dataDir };
}
