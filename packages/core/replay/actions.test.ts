import { assertEquals, assertStringIncludes } from "@std/assert";
import type { AuditEntry } from "../tools/audit.ts";
import { actionProblem } from "./actions.ts";
import type { ExpectedTool } from "./corpus.ts";

const expected = (overrides: Partial<ExpectedTool> = {}): ExpectedTool => ({
    name: "remember",
    verdict: "confirm",
    input: {},
    ...overrides,
});

const entry = (overrides: Partial<AuditEntry> = {}): AuditEntry => ({
    at: "2026-01-01T00:00:00.000Z",
    turn_id: "t1",
    tool: "remember",
    effect_class: "local_write",
    input: { text: "Buy  Milk" },
    verdict: "confirm",
    approved: true,
    outcome: "ok",
    ...overrides,
});

Deno.test("matching calls have no problem, and no calls match no calls", () => {
    assertEquals(actionProblem([], []), undefined);
    assertEquals(actionProblem([expected()], [entry()]), undefined);
});

Deno.test("a missing call and an extra call are problems", () => {
    assertStringIncludes(actionProblem([expected()], []) ?? "", "expected 1 tool call(s)");
    assertStringIncludes(actionProblem([], [entry()]) ?? "", "got 1 [remember]");
});

Deno.test("calls in the wrong order are a problem", () => {
    const problem = actionProblem(
        [expected({ name: "remember" }), expected({ name: "forget" })],
        [entry({ tool: "forget" }), entry()],
    );

    assertStringIncludes(problem ?? "", "call 1 (remember): called forget");
});

Deno.test("a different verdict is a problem", () => {
    assertStringIncludes(
        actionProblem([expected({ verdict: "allow" })], [entry()]) ?? "",
        "verdict was confirm, expected allow",
    );
});

Deno.test("approved is only compared when the case gives it", () => {
    assertEquals(actionProblem([expected({ approved: true })], [entry()]), undefined);
    assertStringIncludes(
        actionProblem([expected({ approved: false })], [entry()]) ?? "",
        "approved was true, expected false",
    );
    assertEquals(actionProblem([expected()], [entry({ approved: false })]), undefined);
});

Deno.test("an error or a timeout is a problem", () => {
    const wrong = [entry({ outcome: "error", error: "boom" }), entry({ outcome: "timeout" })];

    assertStringIncludes(actionProblem([expected()], [wrong[0]]) ?? "", "ended in error: boom");
    assertStringIncludes(actionProblem([expected()], [wrong[1]]) ?? "", "ended in timeout");
});

Deno.test("a string input matches when it is contained, ignoring case and whitespace", () => {
    assertEquals(actionProblem([expected({ input: { text: "buy milk" } })], [entry()]), undefined);
    assertEquals(actionProblem([expected({ input: { text: "milk" } })], [entry()]), undefined);
    assertStringIncludes(
        actionProblem([expected({ input: { text: "bread" } })], [entry()]) ?? "",
        "input text",
    );
});

Deno.test("other inputs match by deep equality, and keys the case omits are ignored", () => {
    const actual = entry({ input: { n: 2, tags: ["a", { b: 1 }], text: "x" } });

    assertEquals(
        actionProblem([expected({ input: { tags: ["a", { b: 1 }] } })], [actual]),
        undefined,
    );
    assertStringIncludes(actionProblem([expected({ input: { n: 3 } })], [actual]) ?? "", "input n");
    assertStringIncludes(actionProblem([expected({ input: { gone: 1 } })], [actual]) ?? "", "gone");
});
