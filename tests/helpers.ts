import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TempDirTracker {
	makeTempDir(): Promise<string>;
	cleanup(): Promise<void>;
}

export function createTempDirTracker(prefix = "holocron-test-"): TempDirTracker {
	const dirs: string[] = [];

	async function makeTempDir(): Promise<string> {
		const dir = await mkdtemp(join(tmpdir(), prefix));
		dirs.push(dir);
		return dir;
	}

	async function cleanup(): Promise<void> {
		while (dirs.length > 0) {
			const dir = dirs.pop();
			if (dir !== undefined) await rm(dir, { recursive: true, force: true });
		}
	}

	return { makeTempDir, cleanup };
}

export function cleanEnv(overrides: Record<string, string | undefined> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined) continue;
		if (key.startsWith("HOLOCRON_") || key === "XDG_CONFIG_HOME" || key === "XDG_STATE_HOME") continue;
		env[key] = value;
	}
	for (const [key, value] of Object.entries(overrides)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	return env;
}
