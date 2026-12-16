import { equal } from "@std/assert";
import type { AuditEntry } from "../tools/audit.ts";
import type { ExpectedTool } from "./corpus.ts";

const squash = (text: string): string => text.toLowerCase().replace(/\s+/g, "");

const inputProblem = (expected: Record<string, unknown>, actual: unknown): string | undefined => {
    const given = typeof actual === "object" && actual !== null
        ? actual as Record<string, unknown>
        : {};

    for (const [key, want] of Object.entries(expected)) {
        const got = given[key];
        const matches = typeof want === "string"
            ? typeof got === "string" && squash(got).includes(squash(want))
            : equal(got, want);

        if (!matches) {
            return `input ${key} was ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`;
        }
    }
};

const callProblem = (expected: ExpectedTool, entry: AuditEntry): string | undefined => {
    if (entry.tool !== expected.name) return `called ${entry.tool}, expected ${expected.name}`;
    if (entry.verdict !== expected.verdict) {
        return `verdict was ${entry.verdict}, expected ${expected.verdict}`;
    }
    if (expected.approved !== undefined && entry.approved !== expected.approved) {
        return `approved was ${entry.approved}, expected ${expected.approved}`;
    }
    if (entry.outcome === "error" || entry.outcome === "timeout") {
        return `ended in ${entry.outcome}${entry.error ? `: ${entry.error}` : ""}`;
    }

    return inputProblem(expected.input, entry.input);
};

/** Why the tool calls differ from the expected ones, or `undefined` when they match. */
export const actionProblem = (
    expected: readonly ExpectedTool[],
    actual: readonly AuditEntry[],
): string | undefined => {
    if (expected.length !== actual.length) {
        const names = (list: readonly { name: string }[]): string =>
            `[${list.map((item) => item.name).join(", ")}]`;

        return `expected ${expected.length} tool call(s) ${
            names(expected)
        }, got ${actual.length} ` +
            names(actual.map((entry) => ({ name: entry.tool })));
    }

    for (const [index, want] of expected.entries()) {
        const problem = callProblem(want, actual[index]);

        if (problem) return `call ${index + 1} (${want.name}): ${problem}`;
    }
};
