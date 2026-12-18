import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { z } from "zod";
import type { EffectClass } from "@lares/protocol";
import { memoryAudit } from "./audit.ts";
import { defaultPolicy } from "./policy.ts";
import { type Confirm, type ConfirmRequest, toolGateway } from "./gateway.ts";
import { defineTool, type Tool } from "./tool.ts";

const fixedNow = () => new Date("2026-12-16T13:05:00Z");

const fakeTool = (
    overrides: Partial<Tool> & { effect_class?: EffectClass } = {},
): { tool: Tool; runs: unknown[] } => {
    const runs: unknown[] = [];
    const tool = defineTool({
        name: "fake",
        description: "A fake tool.",
        effect_class: "local_write",
        timeout_ms: 1000,
        input: z.strictObject({ value: z.string() }),
        run: (input) => {
            runs.push(input);
            return Promise.resolve(`ran ${input.value}`);
        },
        ...overrides,
    } as Tool);

    return { tool, runs };
};

const setup = (
    tools: readonly Tool[],
    answer: boolean | Confirm = true,
    policy?: Parameters<typeof toolGateway>[0]["policy"],
) => {
    const audit = memoryAudit();
    const requests: ConfirmRequest[] = [];
    const confirm: Confirm = typeof answer === "function" ? answer : (request) => {
        requests.push(request);
        return Promise.resolve(answer);
    };
    const gateway = toolGateway({ sources: [tools], audit, confirm, now: fixedNow, policy });

    return { gateway, audit, requests };
};

const context = () => ({ turn_id: "t1", signal: new AbortController().signal });

Deno.test("an allowed non-read call runs and is audited", async () => {
    const { tool, runs } = fakeTool();
    const { gateway, audit, requests } = setup([tool], true, {
        classes: { ...defaultPolicy.classes, local_write: "allow" },
        tools: {},
    });

    const result = await gateway.call("fake", { value: "a" }, context());

    assertEquals(result, { ok: true, text: "ran a" });
    assertEquals(runs, [{ value: "a" }]);
    assertEquals(requests, []);
    assertEquals(audit.entries(), [{
        at: "2026-12-16T13:05:00.000Z",
        turn_id: "t1",
        tool: "fake",
        effect_class: "local_write",
        input: { value: "a" },
        verdict: "allow",
        outcome: "ok",
    }]);
});

Deno.test("read tools are never audited", async () => {
    const { tool } = fakeTool({ effect_class: "read" });
    const { gateway, audit } = setup([tool]);

    await gateway.call("fake", { value: "a" }, context());

    assertEquals(audit.entries(), []);
});

Deno.test("onCall sees read tools too", async () => {
    const { tool } = fakeTool({ effect_class: "read" });
    const seen: string[] = [];
    const gateway = toolGateway({
        sources: [[tool]],
        audit: memoryAudit(),
        confirm: () => Promise.resolve(false),
        onCall: (entry) => seen.push(`${entry.tool} ${entry.outcome}`),
    });

    await gateway.call("fake", { value: "a" }, context());

    assertEquals(seen, ["fake ok"]);
});

Deno.test("confirm yes runs the tool", async () => {
    const { tool, runs } = fakeTool();
    const { gateway, audit } = setup([tool], true);

    const result = await gateway.call("fake", { value: "a" }, context());

    assertEquals(result.ok, true);
    assertEquals(runs.length, 1);
    assertEquals(audit.entries()[0].verdict, "confirm");
    assertEquals(audit.entries()[0].approved, true);
});

Deno.test("confirm no declines and does not run", async () => {
    const { tool, runs } = fakeTool();
    const { gateway, audit } = setup([tool], false);

    const result = await gateway.call("fake", { value: "a" }, context());

    assertEquals(result, { ok: false, error: "The user declined" });
    assertEquals(runs, []);
    assertEquals(audit.entries().length, 1);
    assertEquals(audit.entries()[0].approved, false);
    assertEquals(audit.entries()[0].outcome, "declined");
});

Deno.test("deny never confirms or runs", async () => {
    const { tool, runs } = fakeTool({ effect_class: "destructive" });
    const { gateway, audit, requests } = setup([tool]);

    const result = await gateway.call("fake", { value: "a" }, context());

    assertEquals(result, { ok: false, error: "fake is not allowed" });
    assertEquals(runs, []);
    assertEquals(requests, []);
    assertEquals(audit.entries()[0].outcome, "denied");
    assertEquals("approved" in audit.entries()[0], false);
});

Deno.test("confirm gets the tool's question, or the default", async () => {
    const asked = fakeTool({
        question: (input, language) =>
            `Write ${(input as { value: string }).value} in ${language}?`,
    });
    const first = setup([asked.tool]);
    await first.gateway.call("fake", { value: "a" }, context());

    const { question, ...request } = first.requests[0];

    assertEquals(request, { turn_id: "t1", tool: "fake", input: { value: "a" } });
    assertEquals(question("fr"), "Write a in fr?");

    const plain = setup([fakeTool().tool]);
    await plain.gateway.call("fake", { value: "a" }, context());

    assertEquals(plain.requests[0].question("en"), "Should I use fake?");
    assertEquals(plain.requests[0].question("fr"), "Dois-je utiliser fake\u00a0?");
    assertEquals(plain.requests[0].question("de"), "Should I use fake?");
});

Deno.test("invalid input is an error result and is not run or audited", async () => {
    const { tool, runs } = fakeTool();
    const { gateway, audit, requests } = setup([tool]);

    const result = await gateway.call("fake", { value: 1 }, context());

    assertEquals(result.ok, false);
    assertEquals(runs, []);
    assertEquals(requests, []);
    assertEquals(audit.entries(), []);
});

Deno.test("an unknown tool is an error result", async () => {
    const { gateway } = setup([]);

    const result = await gateway.call("nope", {}, context());

    assertEquals(result, { ok: false, error: "Unknown tool: nope" });
});

Deno.test("duplicate tool names throw", () => {
    const { tool } = fakeTool();

    assertThrows(
        () =>
            toolGateway({
                sources: [[tool], [tool]],
                audit: memoryAudit(),
                confirm: () => Promise.resolve(true),
            }),
        Error,
        "fake",
    );
});

Deno.test("a tool that ignores the signal still ends at the deadline", async () => {
    const { tool } = fakeTool({
        effect_class: "read",
        timeout_ms: 20,
        run: () => new Promise<string>(() => {}),
    });
    const { gateway } = setup([tool]);

    const result = await gateway.call("fake", { value: "a" }, context());

    assertEquals(result, { ok: false, error: "fake timed out after 20 ms" });
});

Deno.test("a timeout is audited as timeout", async () => {
    const { tool } = fakeTool({ timeout_ms: 20, run: () => new Promise<string>(() => {}) });
    const { gateway, audit } = setup([tool], true);

    await gateway.call("fake", { value: "a" }, context());

    assertEquals(audit.entries()[0].outcome, "timeout");
});

Deno.test("onSlow is called once a run passes slowToolMs, never for a slow confirmation", async () => {
    const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
    const { tool: slowTool } = fakeTool({
        name: "slow",
        run: () => delay(60).then(() => "done"),
    });
    const { tool: fastTool } = fakeTool();
    const gateway = toolGateway({
        sources: [[slowTool, fastTool]],
        audit: memoryAudit(),
        confirm: () => delay(60).then(() => true),
        slowToolMs: 20,
    });
    let slow = 0;
    const slowContext = () => ({ ...context(), onSlow: () => slow++ });

    await gateway.call("fake", { value: "a" }, slowContext());
    const afterFast = slow;
    await gateway.call("slow", { value: "a" }, slowContext());

    assertEquals(afterFast, 0);
    assertEquals(slow, 1);
});

Deno.test("a tool that throws is an error result", async () => {
    const { tool } = fakeTool({ run: () => Promise.reject(new Error("boom")) });
    const { gateway, audit } = setup([tool], true);

    const result = await gateway.call("fake", { value: "a" }, context());

    assertEquals(result, { ok: false, error: "boom" });
    assertEquals(audit.entries()[0].outcome, "error");
    assertEquals(audit.entries()[0].error, "boom");
});

Deno.test("the deadline does not cover the confirmation wait", async () => {
    const { tool } = fakeTool({ timeout_ms: 20 });
    const slow: Confirm = async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return true;
    };
    const { gateway } = setup([tool], slow);

    const result = await gateway.call("fake", { value: "a" }, context());

    assertEquals(result.ok, true);
});

Deno.test("an aborted turn rejects before the call starts", async () => {
    const { tool, runs } = fakeTool();
    const { gateway } = setup([tool]);
    const controller = new AbortController();
    controller.abort("stop");

    const error = await assertRejects(() =>
        gateway.call("fake", { value: "a" }, { turn_id: "t1", signal: controller.signal })
    );

    assertEquals(error, "stop");
    assertEquals(runs, []);
});

Deno.test("an aborted turn rejects during the run", async () => {
    const { tool } = fakeTool({ run: () => new Promise<string>(() => {}) });
    const { gateway } = setup([tool], true);
    const controller = new AbortController();

    const pending = gateway.call("fake", { value: "a" }, {
        turn_id: "t1",
        signal: controller.signal,
    });
    setTimeout(() => controller.abort("stop"), 10);

    assertEquals(await assertRejects(() => pending), "stop");
});

Deno.test("an aborted turn rejects during the confirmation", async () => {
    const { tool, runs } = fakeTool();
    const controller = new AbortController();
    const confirm: Confirm = () => {
        controller.abort("stop");
        return Promise.resolve(true);
    };
    const { gateway } = setup([tool], confirm);

    const pending = gateway.call("fake", { value: "a" }, {
        turn_id: "t1",
        signal: controller.signal,
    });

    assertEquals(await assertRejects(() => pending), "stop");
    assertEquals(runs, []);
});

Deno.test("authorize allows, denies and declines with audit outcomes", async () => {
    const allowed = setup([], true);
    const verdicts = await allowed.gateway.authorize(
        { name: "a", effect_class: "local_write" },
        { x: 1 },
        context(),
    );

    assertEquals(verdicts, { allowed: true });
    assertEquals(allowed.audit.entries()[0].outcome, "allowed");
    assertEquals(allowed.audit.entries()[0].approved, true);

    const denied = setup([]);
    const deniedResult = await denied.gateway.authorize(
        { name: "b", effect_class: "destructive" },
        {},
        context(),
    );

    assertEquals(deniedResult, { allowed: false, reason: "b is not allowed" });
    assertEquals(denied.audit.entries()[0].outcome, "denied");

    const declined = setup([], false);
    const declinedResult = await declined.gateway.authorize(
        { name: "c", effect_class: "egress" },
        {},
        context(),
    );

    assertEquals(declinedResult, { allowed: false, reason: "The user declined" });
    assertEquals(declined.audit.entries()[0].outcome, "declined");
    assert(declined.audit.entries()[0].approved === false);
});

Deno.test("authorize asks with the tool name, in the turn's language", async () => {
    const { gateway, requests } = setup([]);

    await gateway.authorize({ name: "Bash", effect_class: "local_write" }, {}, context());

    assertEquals(requests[0].question("en"), "Should I use Bash?");
    assertEquals(requests[0].question("fr"), "Dois-je utiliser Bash\u00a0?");
    assertEquals(requests[0].question("de"), "Should I use Bash?");
});

Deno.test("authorize does not audit read tools", async () => {
    const { gateway, audit } = setup([]);

    await gateway.authorize({ name: "r", effect_class: "read" }, {}, context());

    assertEquals(audit.entries(), []);
});

Deno.test("an abort during the confirmation is audited as aborted", async () => {
    const { tool, runs } = fakeTool();
    const controller = new AbortController();
    const confirm: Confirm = () => {
        controller.abort("stop");
        return Promise.resolve(true);
    };
    const { gateway, audit } = setup([tool], confirm);

    await assertRejects(() =>
        gateway.call("fake", { value: "a" }, { turn_id: "t1", signal: controller.signal })
    );

    assertEquals(runs, []);
    assertEquals(audit.entries().map((e) => e.outcome), ["aborted"]);
});

Deno.test("an abort during the run is audited as aborted", async () => {
    const { tool } = fakeTool({ run: () => new Promise<string>(() => {}) });
    const { gateway, audit } = setup([tool], true);
    const controller = new AbortController();

    const pending = gateway.call("fake", { value: "a" }, {
        turn_id: "t1",
        signal: controller.signal,
    });
    setTimeout(() => controller.abort("stop"), 10);

    assertEquals(await assertRejects(() => pending), "stop");
    assertEquals(audit.entries().map((e) => e.outcome), ["aborted"]);
});

Deno.test("a turn aborted after the verdict rejects without running or hanging", async () => {
    const { tool, runs } = fakeTool({ run: () => new Promise<string>(() => {}) });
    const controller = new AbortController();
    const audit = memoryAudit();
    const gateway = toolGateway({
        sources: [[tool]],
        audit,
        confirm: () => Promise.resolve(true),
        policy: { classes: { ...defaultPolicy.classes, local_write: "allow" }, tools: {} },
        now: () => {
            controller.abort("stop");
            return fixedNow();
        },
    });

    const error = await assertRejects(() =>
        gateway.call("fake", { value: "a" }, { turn_id: "t1", signal: controller.signal })
    );

    assertEquals(error, "stop");
    assertEquals(runs, []);
    assertEquals(audit.entries().map((e) => e.outcome), ["aborted"]);
});

Deno.test("a tool with an invalid manifest throws at construction", () => {
    const badName = fakeTool({ name: "WebFetch" }).tool;
    const badTimeout = fakeTool({ timeout_ms: 0 }).tool;

    assertThrows(() => setup([badName]), Error, "WebFetch");
    assertThrows(() => setup([badTimeout]), Error, "fake");
});

Deno.test("a function source is read at each use, so its tools come and go", async () => {
    const { tool: first } = fakeTool({ name: "first" });
    const { tool: second } = fakeTool({ name: "second" });
    let current: readonly Tool[] = [first];
    const gateway = toolGateway({
        sources: [() => current],
        audit: memoryAudit(),
        confirm: () => Promise.resolve(true),
        policy: { classes: { ...defaultPolicy.classes, local_write: "allow" }, tools: {} },
    });

    assertEquals(gateway.tools.map((t) => t.name), ["first"]);

    current = [first, second];

    assertEquals(gateway.tools.map((t) => t.name), ["first", "second"]);
    assertEquals(await gateway.call("second", { value: "a" }, context()), {
        ok: true,
        text: "ran a",
    });

    current = [second];

    assertEquals(gateway.tools.map((t) => t.name), ["second"]);
    assertEquals(await gateway.call("first", { value: "a" }, context()), {
        ok: false,
        error: "Unknown tool: first",
    });
});

Deno.test("a function source's duplicate or invalid tool is skipped, and a fixed tool wins", () => {
    const fixed = fakeTool({ name: "same", description: "fixed" }).tool;
    const dynamic = fakeTool({ name: "same", description: "dynamic" }).tool;
    const invalid = fakeTool({ name: "Bad Name" }).tool;
    const valid = fakeTool({ name: "valid" }).tool;
    const gateway = toolGateway({
        sources: [() => [dynamic, invalid, valid], [fixed]],
        audit: memoryAudit(),
        confirm: () => Promise.resolve(true),
    });

    assertEquals(gateway.tools.map((t) => [t.name, t.description]), [
        ["same", "fixed"],
        ["valid", "A fake tool."],
    ]);
});

Deno.test("the audit records the parsed input", async () => {
    const { tool } = fakeTool({
        input: z.strictObject({ value: z.string().default("d") }),
        run: () => Promise.resolve("ok"),
    });
    const { gateway, audit } = setup([tool], true);

    await gateway.call("fake", {}, context());

    assertEquals(audit.entries()[0].input, { value: "d" });
});
