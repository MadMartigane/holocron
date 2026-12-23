import { describe, expect, test } from "bun:test";
import { assertWritableFormat, templateFor } from "../../src/core/markdown.ts";

// Ported from holocron.test.ts:209-224 ("holocron format version"); assertions unchanged.
describe("holocron format version", () => {
	test("a new file starts with the frontmatter that declares the format", () => {
		const template = templateFor("TODO");
		expect(template.startsWith("---\nholocron-format: 1\n---\n\n# TODO")).toBe(
			true,
		);
		expect(template.endsWith("## Sujets\n")).toBe(true);
	});

	test("a file declaring another format is refused; a legacy or current file is accepted", () => {
		expect(() =>
			assertWritableFormat("TODO.md", "---\nholocron-format: 2\n---\n# TODO\n"),
		).toThrow('declares holocron-format "2"');
		expect(() =>
			assertWritableFormat("TODO.md", "---\nholocron-format: 1\n---\n# TODO\n"),
		).not.toThrow();
		expect(() => assertWritableFormat("TODO.md", "# TODO\n")).not.toThrow();
	});
});
