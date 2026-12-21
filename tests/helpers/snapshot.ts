import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";

/** One entry of a recursive memory-tree snapshot (see `snapshotMemoryTree`). */
export interface MemoryTreeEntry {
	readonly relativePath: string;
	readonly kind: "file" | "directory" | "symlink" | "other";
	readonly contentBase64: string;
}

/**
 * A recursive, sorted snapshot of every descendant of `root` (test-only): each
 * entry carries the posix-style relative path, the kind and the content as
 * base64. Regular files are read as raw bytes; directories (including empty
 * ones) and dotfiles are recorded with empty content; symlinks are recorded
 * from `readlink` without being followed. Comparing two snapshots proves that
 * every byte is unchanged, not only the directory names.
 */
export async function snapshotMemoryTree(
	root: string,
): Promise<MemoryTreeEntry[]> {
	const entries: MemoryTreeEntry[] = [];
	const walk = async (dir: string, prefix: string): Promise<void> => {
		for (const name of await readdir(dir)) {
			const full = join(dir, name);
			const relativePath = prefix === "" ? name : `${prefix}/${name}`;
			const stats = await lstat(full);
			if (stats.isSymbolicLink()) {
				const target = await readlink(full);
				entries.push({
					relativePath,
					kind: "symlink",
					contentBase64: Buffer.from(target, "utf8").toString("base64"),
				});
			} else if (stats.isDirectory()) {
				entries.push({ relativePath, kind: "directory", contentBase64: "" });
				await walk(full, relativePath);
			} else if (stats.isFile()) {
				const bytes = await readFile(full);
				entries.push({
					relativePath,
					kind: "file",
					contentBase64: bytes.toString("base64"),
				});
			} else {
				entries.push({ relativePath, kind: "other", contentBase64: "" });
			}
		}
	};
	await walk(root, "");
	entries.sort((a, b) => {
		if (a.relativePath < b.relativePath) return -1;
		if (a.relativePath > b.relativePath) return 1;
		return 0;
	});
	return entries;
}
