/**
 * Configuration and path handling of the holocron core.
 *
 * The core never hard-codes a harness directory (`~/.omp`, `PLUGIN_DATA`,
 * VoiceMesh): the adapter supplies the configuration file path, and the file
 * holds one absolute `dataDir`. Ported from the reference configuration and
 * path handling (index.ts:96-194, 318-353, 675-697), with the harness-specific
 * configuration location passed in instead of the OMP constant.
 *
 * No adapter import.
 */
import { mkdir } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isDocumentNote } from "./markdown.ts";
import {
	isDirectory,
	isVisiblePath,
	readOptionalFile,
	writeFileAtomic,
} from "./storage.ts";

/** The parsed content of the configuration file. */
export interface HolocronConfig {
	readonly dataDir: string;
}

/**
 * The configuration states: `null` when the file does not exist (unset),
 * `"invalid"` when it is unreadable or holds no absolute `dataDir`, and
 * `HolocronConfig` when it is ready.
 */
export type ConfigState = HolocronConfig | null | "invalid";

/** Whether two configuration states have the same effective value. */
export function sameConfigState(
	left: ConfigState,
	right: ConfigState,
): boolean {
	if (
		left === null ||
		left === "invalid" ||
		right === null ||
		right === "invalid"
	) {
		return left === right;
	}
	return left.dataDir === right.dataDir;
}

/** The problem that stops writes, beyond the configuration states. */
export type DataDirProblem = "unset" | "invalid" | "missing";

/** The memory directory, or the one problem that stops writes. */
export type DataDirStatus =
	| { readonly dataDir: string }
	| { readonly problem: DataDirProblem; readonly message: string };

/**
 * The harness-specific references that appear in configuration messages: the
 * configuration file path and the name of the setup operation.
 */
export interface ConfigReference {
	readonly configPath: string;
	readonly setupOperation: string;
}

/**
 * Reads the configuration file at `configPath` (supplied by the adapter).
 * Returns `null` when the file does not exist, `"invalid"` when it cannot be
 * read or parsed or holds no absolute `dataDir`, and the config when ready.
 */
export async function loadConfig(configPath: string): Promise<ConfigState> {
	let raw: string | undefined;
	try {
		raw = await readOptionalFile(configPath);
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
	const dataDir =
		typeof parsed === "object" && parsed !== null && "dataDir" in parsed
			? parsed.dataDir
			: undefined;
	return typeof dataDir === "string" && isAbsolute(dataDir)
		? { dataDir }
		: "invalid";
}

/**
 * The memory directory, or the one problem that stops writes. The `unset`
 * message is the tool error only; `invalid` and `missing` also serve the
 * startup notice.
 */
export async function dataDirStatus(
	config: ConfigState,
	reference: ConfigReference,
): Promise<DataDirStatus> {
	if (config === null) {
		return {
			problem: "unset",
			message: `holocron: no memory directory is configured. Ask the user for its absolute path, then call ${reference.setupOperation}.`,
		};
	}
	if (config === "invalid") {
		return {
			problem: "invalid",
			message: `holocron: ${reference.configPath} is unreadable or has no absolute "dataDir".`,
		};
	}
	if (!(await isDirectory(config.dataDir))) {
		return {
			problem: "missing",
			message: `holocron: the memory directory ${config.dataDir} does not exist.`,
		};
	}
	return { dataDir: config.dataDir };
}

/**
 * Expands a path typed for setup: a leading `~` becomes the home directory,
 * and the result must be absolute. Relative paths are refused.
 */
export function resolveSetupPath(
	typedPath: string,
	homeDirectory: string,
): string {
	const expanded = typedPath.replace(/^~(?=$|\/)/, homeDirectory);
	if (!isAbsolute(expanded)) {
		throw new Error(
			"holocron: give an absolute path or a path starting with ~.",
		);
	}
	return resolve(expanded);
}

/**
 * Writes the configuration file as `{ "dataDir": "<absolute>" }` JSON, through
 * the atomic writer so a failed write never leaves a truncated file.
 */
export async function writeConfig(
	configPath: string,
	dataDir: string,
): Promise<void> {
	await mkdir(dirname(configPath), { recursive: true, mode: 0o700 });
	await writeFileAtomic(
		configPath,
		`${JSON.stringify({ dataDir }, null, 2)}\n`,
		{ mode: 0o600 },
	);
}

/**
 * The memory-relative path of a document note; refused when it leaves the
 * memory directory or is not a document note (a root memory file, a non
 * Markdown file, a hidden dotfile/dot-directory, or a traversal).
 */
export function notePath(dataDir: string, note: string): string {
	const relativePath = relative(dataDir, resolve(dataDir, note))
		.split(sep)
		.join("/");
	const leaves =
		relativePath === "" ||
		isAbsolute(relativePath) ||
		relativePath.split("/")[0] === "..";
	if (leaves || !isVisiblePath(relativePath) || !isDocumentNote(relativePath)) {
		throw new Error(
			`holocron: "${note}" is not a document note of the memory directory.`,
		);
	}
	return relativePath;
}
