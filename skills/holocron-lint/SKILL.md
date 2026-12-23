---
name: holocron-lint
description: "Run the holocron lint over the configured memory directory: repair the certain findings, rebuild INDEX.md and list every remaining problem for the user's decision. Load when the user asks to lint, check or clean the holocron memory, or when a holocron message reports lint problems."
user-invocable: true
---

# holocron-lint

Runs the holocron lint: repairs what has one certain, non-deleting correction, rebuilds `INDEX.md`, and lists every other finding (HL1-HL8) for the user's decision. Nothing is deleted silently.

## Steps

1. Read the `holocron` skill (`holocron:holocron`) first when you have not read it in this session, for the file formats and the HL rules.
2. Call the holocron lint tool, `mcp_holocron.lint`, with no arguments. It is the lint operation of this plugin: the MCP server registers the leaf name `lint`, and Vibe derives the qualified name with the `mcp_<server>` rule from the server name (the `mcp.json` source id `holocron`). The injected index does not name the lint operation — its header names only the save, edit and forget operations and the holocron skill.
3. Present the report to the user: the `repaired:` section, then the `needs decision:` section, then the summary line.
4. When findings need a decision, ask the user in one line what to do with each. Never delete or rewrite memory content on your own.

The user can also invoke this skill directly as `/holocron:holocron-lint` (Vibe resolves plugin skills only by their qualified name `holocron:holocron-lint`).
