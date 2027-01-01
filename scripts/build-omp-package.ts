import { copyFile, cp, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const ompDir = join(root, "omp");
const manifestPath = join(ompDir, "package.json");
const rootPackage = (await Bun.file(join(root, "package.json")).json()) as {
	version: string;
	engines: { bun: string };
};

for (const path of ["index.js", "package.json", "LICENSE", "rules", "skills"]) {
	await rm(join(ompDir, path), { recursive: true, force: true });
}
await mkdir(ompDir, { recursive: true });

const output = await Bun.build({
	entrypoints: [join(root, "src/adapters/omp/index.ts")],
	outdir: ompDir,
	target: "bun",
});
if (!output.success) {
	throw new AggregateError(output.logs, "Failed to bundle the OMP extension");
}

await copyFile(join(root, "LICENSE"), join(ompDir, "LICENSE"));

await mkdir(join(ompDir, "rules"), { recursive: true });
await copyFile(
	join(root, "rules/holocron.md"),
	join(ompDir, "rules/holocron.md"),
);

await mkdir(join(ompDir, "skills"), { recursive: true });
for (const skill of ["holocron", "obsidian-markdown"]) {
	await cp(join(root, "skills", skill), join(ompDir, "skills", skill), {
		recursive: true,
	});
}

const manifest = {
	name: "holocron",
	version: rootPackage.version,
	private: true,
	type: "module",
	license: "MIT",
	engines: { bun: rootPackage.engines.bun },
	omp: { extensions: ["./index.js"] },
	files: ["index.js", "LICENSE", "README.md", "rules/", "skills/"],
};
await Bun.write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

const formatter = Bun.spawn({
	cmd: [
		"bunx",
		"biome",
		"format",
		"--write",
		"--vcs-use-ignore-file=false",
		manifestPath,
	],
	cwd: root,
	stdout: "inherit",
	stderr: "inherit",
});
const formatExitCode = await formatter.exited;
if (formatExitCode !== 0) {
	throw new Error(
		`Biome failed to format ${manifestPath} (exit ${formatExitCode})`,
	);
}
