import { describe, expect, test } from "bun:test";
import { messageTokens } from "../../src/core/text.ts";

// Ported from holocron.test.ts:110-121 ("holocron message tokens"); assertions unchanged.
describe("holocron message tokens", () => {
	test("an unquoted path loses its trailing full stop and is a whole token", () => {
		const tokens = messageTokens("mon dossier est /Users/me/notes/mem.");
		expect(tokens).toContain("/Users/me/notes/mem");
		expect(tokens).not.toContain("/Users/me");
	});

	test("a quoted path keeps its spaces", () => {
		expect(messageTokens('dossier "/Users/me/My Notes"')).toContain(
			"/Users/me/My Notes",
		);
	});
});
