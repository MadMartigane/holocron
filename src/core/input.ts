/**
 * Shared input and write-context validation helpers for transports (CLI RPC,
 * Vibe MCP server, Vibe hooks). Pure functions, no filesystem access, no
 * adapter import.
 */
import type { WriteContext } from "./provenance.ts";
import type { EntryFile, MemoryFile } from "./types.ts";

/** Returns `value` when it is a plain non-null, non-array object. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Extracts a required string field from a parameter record. */
export function requiredString(
	params: Record<string, unknown>,
	field: string,
	prefix: string,
): string {
	const value = params[field];
	if (typeof value !== "string") {
		throw new Error(`${prefix}: ${field} must be a string.`);
	}
	return value;
}

/** Extracts an optional string field from a parameter record. */
export function optionalString(
	params: Record<string, unknown>,
	field: string,
	prefix: string,
): string | undefined {
	const value = params[field];
	if (value === undefined) return undefined;
	if (typeof value !== "string") {
		throw new Error(`${prefix}: ${field} must be a string.`);
	}
	return value;
}

/** Validates a memory file name (`KNOWLEDGE`, `TODO` or `GLOSSARY`). */
export function memoryFileOf(value: unknown, prefix: string): MemoryFile {
	if (value === "KNOWLEDGE" || value === "TODO" || value === "GLOSSARY") {
		return value;
	}
	throw new Error(`${prefix}: file must be KNOWLEDGE, TODO or GLOSSARY.`);
}

/** Validates an entry file name (`KNOWLEDGE` or `TODO`). */
export function entryFileOf(value: unknown, prefix: string): EntryFile {
	if (value === "KNOWLEDGE" || value === "TODO") return value;
	throw new Error(`${prefix}: file must be KNOWLEDGE or TODO.`);
}

/**
 * Validates the shape of a trusted `WriteContext`. Enforces a non-empty
 * `sessionId` and an array of string `inputs`.
 */
export function parseWriteContext(
	value: unknown,
	prefix: string,
): WriteContext {
	const record = asRecord(value);
	if (record === undefined) {
		throw new Error(`${prefix}: a trusted context object is required.`);
	}
	const { kind, sessionId, inputs } = record;
	if (kind !== "main" && kind !== "subagent") {
		throw new Error(`${prefix}: context.kind must be "main" or "subagent".`);
	}
	if (typeof sessionId !== "string" || sessionId === "") {
		throw new Error(`${prefix}: context.sessionId must be a non-empty string.`);
	}
	if (!Array.isArray(inputs)) {
		throw new Error(`${prefix}: context.inputs must be an array of strings.`);
	}
	const strings: string[] = [];
	for (const input of inputs) {
		if (typeof input !== "string") {
			throw new Error(`${prefix}: context.inputs must be an array of strings.`);
		}
		strings.push(input);
	}
	return { kind, sessionId, inputs: strings };
}
