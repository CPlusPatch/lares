import { assertEquals, assertRejects } from "@std/assert";
import { z } from "zod";
import type { CanUseTool, query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { memoryAudit } from "../tools/audit.ts";
import { calculatorTool } from "../tools/calculator.ts";
import { type Confirm, type ToolGateway, toolGateway } from "../tools/gateway.ts";
import { defaultPolicy, type Policy } from "../tools/policy.ts";
import { defineTool } from "../tools/tool.ts";
import { agentSdkBrain, type Sdk, textDeltas } from "./agent_sdk.ts";
import type { BrainTier } from "./brain.ts";

// The SDK's messages are large, so tests build only the fields the adapter reads.
const message = (fields: object): SDKMessage => fields as unknown as SDKMessage;

const text = (text: string, parent: string | null = null): SDKMessage =>
    message({
        type: "stream_event",
        parent_tool_use_id: parent,
        event: { type: "content_block_delta", delta: { type: "text_delta", text } },
    });

const result = (subtype: string): SDKMessage => message({ type: "result", subtype });

const block = (type: string, parent: string | null = null): SDKMessage =>
    message({
        type: "stream_event",
        parent_tool_use_id: parent,
        event: { type: "content_block_start", content_block: { type } },
    });

const source = async function* (messages: readonly SDKMessage[]): AsyncGenerator<SDKMessage> {
    yield* messages;
};

const collect = async (deltas: AsyncIterable<string>): Promise<string[]> => {
    const all: string[] = [];
    for await (const delta of deltas) all.push(delta);

    return all;
};

Deno.test("text deltas of the main agent come out in order, and nothing else", async () => {
    const messages = source([
        message({ type: "system", subtype: "init" }),
        text("Hel"),
        block("text"),
        text("ignored", "toolu_1"),
        text("lo"),
        result("success"),
    ]);

    const deltas = await collect(textDeltas(messages, new AbortController().signal));

    assertEquals(deltas, ["Hel", "lo"]);
});

Deno.test("a tool call after text adds one break, so a spoken sentence ends before the tool runs", async () => {
    const messages = source([
        text("Let me check."),
        block("tool_use"),
        block("tool_use"),
        text("It's "),
        text("sunny."),
        block("tool_use"),
        result("success"),
    ]);

    const deltas = await collect(textDeltas(messages, new AbortController().signal));

    assertEquals(deltas, ["Let me check.", "\n\n", "It's ", "sunny.", "\n\n"]);
});

Deno.test("no break comes before the first text, or from other blocks and subagents", async () => {
    const messages = source([
        block("tool_use"),
        text("a"),
        block("text"),
        text("b"),
        block("server_tool_use"),
        block("tool_use", "toolu_1"),
        text("c", "toolu_1"),
    ]);

    const deltas = await collect(textDeltas(messages, new AbortController().signal));

    assertEquals(deltas, ["a", "b"]);
});

Deno.test("an error result throws an error naming its subtype", async () => {
    const messages = source([text("a"), result("error_max_turns")]);

    await assertRejects(
        () => collect(textDeltas(messages, new AbortController().signal)),
        Error,
        "error_max_turns",
    );
});

Deno.test("after an abort no more deltas come out and it rejects with the reason", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const messages = source([text("a"), text("b"), text("c")]);
    const seen: string[] = [];

    const error = await assertRejects(async () => {
        for await (const delta of textDeltas(messages, controller.signal)) {
            seen.push(delta);
            controller.abort(reason);
        }
    });

    assertEquals(seen, ["a"]);
    assertEquals(error, reason);
});

Deno.test("after an abort it reads on to the result, whatever its subtype, and no further", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    let read = 0;
    const messages = async function* (): AsyncGenerator<SDKMessage> {
        for (
            const next of [text("a"), text("b"), result("error_during_execution"), text("late")]
        ) {
            read++;
            yield next;
        }
    };

    const error = await assertRejects(async () => {
        for await (const _ of textDeltas(messages(), controller.signal)) {
            controller.abort(reason);
        }
    });

    assertEquals(error, reason);
    assertEquals(read, 3);
});

Deno.test("a mirror error is not a delta and does not end the turn", async () => {
    const messages = source([
        message({ type: "system", subtype: "mirror_error", error: "disk full" }),
        text("a"),
        result("success"),
    ]);

    assertEquals(await collect(textDeltas(messages, new AbortController().signal)), ["a"]);
});

Deno.test("an SDK error thrown while aborted becomes the abort reason", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const failing = async function* (): AsyncGenerator<SDKMessage> {
        yield text("a");
        controller.abort(reason);

        throw new Error("Claude Code process aborted by user");
    };

    const error = await assertRejects(() => collect(textDeltas(failing(), controller.signal)));

    assertEquals(error, reason);
});

type Call = Parameters<typeof query>[0];

const fakeQuery = (calls: Call[], messages: readonly SDKMessage[] = []) => {
    let closed = 0;
    let interrupted = 0;
    const run = ((params: Call) => {
        calls.push(params);
        const generator = source(messages) as ReturnType<typeof query>;
        generator.close = () => {
            closed++;
        };
        generator.interrupt = () => {
            interrupted++;

            return Promise.resolve(undefined);
        };

        return generator;
    }) as typeof query;

    return { run, closed: () => closed, interrupted: () => interrupted };
};

type ToolCall = { name: string; description: string; shape: unknown; handler: Handler };
type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<unknown>;

// Stubs record what the brain hands the SDK; `servers` holds the options of each server built.
const fakeSdk = (run: typeof query) => {
    const registered: ToolCall[] = [];
    const servers: { name: string; version: string; tools: ToolCall[] }[] = [];
    const sdk = {
        query: run,
        tool: (name: string, description: string, shape: unknown, handler: Handler) => {
            const call = { name, description, shape, handler };
            registered.push(call);

            return call;
        },
        createSdkMcpServer: (options: { name: string; version: string; tools: ToolCall[] }) => {
            servers.push(options);

            return options;
        },
    } as unknown as Sdk;

    return { sdk, registered, servers };
};

const denyConfirm: Confirm = () => Promise.resolve(false);

const throwingTool = defineTool({
    name: "boom",
    description: "Always fails.",
    effect_class: "read",
    timeout_ms: 1000,
    input: z.strictObject({}),
    run: () => Promise.reject(new Error("it broke")),
});

const setup = (options: { policy?: Policy; messages?: readonly SDKMessage[] } = {}) => {
    const calls: Call[] = [];
    const { run } = fakeQuery(calls, options.messages ?? [text("a"), result("success")]);
    const audit = memoryAudit();
    const gateway = toolGateway({
        sources: [[calculatorTool(), throwingTool]],
        audit,
        confirm: denyConfirm,
        policy: options.policy,
    });
    const stubs = fakeSdk(run);
    const brain = agentSdkBrain({ gateway, sdk: stubs.sdk });

    return { calls, audit, brain, ...stubs };
};

const turn = (signal: AbortSignal = new AbortController().signal) =>
    ({ turn_id: "turn-1", prompt: "p", tier: "fast", signal }) as const;

const gateway = toolGateway({
    sources: [[]],
    audit: memoryAudit(),
    confirm: denyConfirm,
});

Deno.test("the SDK gets the system prompt", async () => {
    const calls: Call[] = [];
    const { sdk } = fakeSdk(fakeQuery(calls, [result("success")]).run);
    const brain = agentSdkBrain({ gateway, sdk, systemPrompt: () => "Be brief." });

    await collect(brain.stream(turn()));

    assertEquals(calls[0].options?.systemPrompt, "Be brief.");
});

Deno.test("the system prompt is evaluated anew on each turn", async () => {
    const calls: Call[] = [];
    const { sdk } = fakeSdk(fakeQuery(calls, [result("success")]).run);
    let count = 0;
    const brain = agentSdkBrain({ gateway, sdk, systemPrompt: () => `Prompt ${++count}` });

    await collect(brain.stream(turn()));
    await collect(brain.stream(turn()));

    assertEquals(calls.map((call) => call.options?.systemPrompt), ["Prompt 1", "Prompt 2"]);
});

Deno.test("the SDK runs outside any project, without auto memory or other MCP servers", async () => {
    const calls: Call[] = [];
    const { sdk } = fakeSdk(fakeQuery(calls, [result("success")]).run);
    const brain = agentSdkBrain({ gateway, sdk });

    await collect(brain.stream(turn()));

    assertEquals(calls[0].options?.cwd, "/");
    assertEquals(calls[0].options?.settings, {
        autoMemoryEnabled: false,
        autoCompactWindow: 100_000,
    });
    assertEquals(calls[0].options?.settingSources, []);
    assertEquals(calls[0].options?.strictMcpConfig, true);
});

Deno.test("each tier gets its model", async () => {
    const models: Record<BrainTier, string> = { fast: "small", deep: "big" };

    for (const tier of ["fast", "deep"] as const) {
        const calls: Call[] = [];
        const { run, closed } = fakeQuery(calls, [text("hi"), result("success")]);
        const brain = agentSdkBrain({ gateway, models, sdk: fakeSdk(run).sdk });

        const deltas = await collect(
            brain.stream({ turn_id: "t", prompt: "p", tier, signal: new AbortController().signal }),
        );

        assertEquals(deltas, ["hi"]);
        assertEquals(String(calls[0].prompt).endsWith("\n\np"), true);
        assertEquals(calls[0].options?.model, models[tier]);
        assertEquals(calls[0].options?.tools, ["WebSearch", "WebFetch"]);
        assertEquals(calls[0].options?.settingSources, []);
        assertEquals(closed(), 1);
    }
});

Deno.test("aborting the turn interrupts the query and leaves the controller alone", async () => {
    const calls: Call[] = [];
    const { run, interrupted } = fakeQuery(calls, [
        text("a"),
        text("b"),
        result("error_during_execution"),
    ]);
    const controller = new AbortController();
    const reason = new Error("stop");
    const seen: string[] = [];
    const brain = agentSdkBrain({ gateway, sdk: fakeSdk(run).sdk });

    const error = await assertRejects(async () => {
        for await (
            const delta of brain.stream({
                turn_id: "t",
                prompt: "p",
                tier: "fast",
                signal: controller.signal,
            })
        ) {
            seen.push(delta);
            controller.abort(reason);
        }
    });

    assertEquals(error, reason);
    assertEquals(seen, ["a"]);
    assertEquals(interrupted(), 1);
    assertEquals(calls[0].options?.abortController?.signal.aborted, false);
});

Deno.test("a turn already aborted rejects without starting the SDK", async () => {
    const calls: Call[] = [];
    const { run } = fakeQuery(calls, [text("a")]);
    const controller = new AbortController();
    const reason = new Error("stop");
    controller.abort(reason);
    const brain = agentSdkBrain({ gateway, sdk: fakeSdk(run).sdk });

    const error = await assertRejects(() =>
        collect(
            brain.stream({ turn_id: "t", prompt: "p", tier: "fast", signal: controller.signal }),
        )
    );

    assertEquals(error, reason);
    assertEquals(calls.length, 0);
});

Deno.test("aborting on the last message still rejects with the reason", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");

    const error = await assertRejects(async () => {
        for await (const _ of textDeltas(source([text("a")]), controller.signal)) {
            controller.abort(reason);
        }
    });

    assertEquals(error, reason);
});

Deno.test("an aborted turn closes the query", async () => {
    const calls: Call[] = [];
    const { run, closed } = fakeQuery(calls, [text("a"), text("b")]);
    const controller = new AbortController();
    const brain = agentSdkBrain({ gateway, sdk: fakeSdk(run).sdk });

    await assertRejects(async () => {
        for await (
            const _ of brain.stream({
                turn_id: "t",
                prompt: "p",
                tier: "fast",
                signal: controller.signal,
            })
        ) {
            controller.abort(new Error("stop"));
        }
    });

    assertEquals(closed(), 1);
});

Deno.test("a finished turn no longer passes aborts on to the SDK", async () => {
    const calls: Call[] = [];
    const { run } = fakeQuery(calls, [text("a"), result("success")]);
    const controller = new AbortController();
    const brain = agentSdkBrain({ gateway, sdk: fakeSdk(run).sdk });

    await collect(
        brain.stream({ turn_id: "t", prompt: "p", tier: "fast", signal: controller.signal }),
    );
    controller.abort();

    assertEquals(calls[0].options?.abortController?.signal.aborted, false);
});

Deno.test("an error result through the brain rejects and closes the query", async () => {
    const calls: Call[] = [];
    const { run, closed } = fakeQuery(calls, [result("error_during_execution")]);
    const brain = agentSdkBrain({ gateway, sdk: fakeSdk(run).sdk });

    await assertRejects(
        () =>
            collect(
                brain.stream(turn()),
            ),
        Error,
        "error_during_execution",
    );

    assertEquals(closed(), 1);
});

Deno.test("the query gets the gateway tools as one server, and the web tools", async () => {
    const { calls, brain, servers } = setup();

    await collect(brain.stream(turn()));

    const options = calls[0].options;
    assertEquals(servers.length, 1);
    assertEquals(servers[0].name, "lares");
    assertEquals(servers[0].tools.map((t) => t.name), ["calculator", "boom"]);
    assertEquals(Object.keys(options?.mcpServers ?? {}), ["lares"]);
    assertEquals(options?.mcpServers?.lares, servers[0] as unknown);
    assertEquals("allowedTools" in (options ?? {}), false);
    assertEquals(options?.tools, ["WebSearch", "WebFetch"]);
    assertEquals(options?.permissionMode, "default");
});

Deno.test("a tool handler calls the gateway with the turn id and maps the results", async () => {
    const { brain, registered } = setup();
    await collect(brain.stream(turn()));
    const handler = (name: string): Handler => {
        const found = registered.find((t) => t.name === name);
        if (!found) throw new Error(`No tool ${name}`);

        return found.handler;
    };

    const ok = await handler("calculator")({ expression: "1 + 2" }, {});
    const bad = await handler("calculator")({ expression: 5 }, {});
    const failed = await handler("boom")({}, {});

    assertEquals(ok, { content: [{ type: "text", text: "3" }] });
    assertEquals((bad as { isError: boolean }).isError, true);
    assertEquals(failed, { content: [{ type: "text", text: "it broke" }], isError: true });
});

Deno.test("a tool handler rejects once the turn is aborted", async () => {
    const { brain, registered } = setup();
    const controller = new AbortController();
    const reason = new Error("stop");
    await collect(brain.stream(turn(controller.signal)));
    controller.abort(reason);

    const error = await assertRejects(() =>
        registered[0].handler({ expression: "1" }, {}) as Promise<unknown>
    );

    assertEquals(error, reason);
});

Deno.test("onSlowTool fires when the gateway reports a slow call, and not once the turn is aborted", async () => {
    const calls: Call[] = [];
    const { run } = fakeQuery(calls, [result("success")]);
    const slowGateway = {
        tools: [calculatorTool()],
        call: (_name: string, _args: unknown, context: { onSlow?: () => void }) => {
            context.onSlow?.();

            return Promise.resolve({ ok: true, text: "done" });
        },
        authorize: () => Promise.resolve({ behavior: "allow" }),
    } as unknown as ToolGateway;
    const stubs = fakeSdk(run);
    const brain = agentSdkBrain({ gateway: slowGateway, sdk: stubs.sdk });
    const controller = new AbortController();
    let slow = 0;
    await collect(brain.stream({ ...turn(controller.signal), onSlowTool: () => slow++ }));

    await stubs.registered[0].handler({}, {});

    assertEquals(slow, 1);

    controller.abort(new Error("stop"));
    await stubs.registered[0].handler({}, {});

    assertEquals(slow, 1);
});

const ask = (
    canUseTool: CanUseTool,
    name: string,
    signal = new AbortController().signal,
    mcpServer?: { name: string; source: "sdk" | "project" },
) => canUseTool(
    name,
    { query: "x" },
    {
        signal,
        toolUseID: "u1",
        requestId: "r1",
        ...(mcpServer ? { mcpServer } : {}),
    } as Parameters<CanUseTool>[2],
);

const permission = async (
    options: Parameters<typeof setup>[0],
    name: string,
    signal?: AbortSignal,
) => {
    const { calls, audit, brain } = setup(options);
    await collect(brain.stream(turn(signal)));
    const canUseTool = calls[0].options?.canUseTool as CanUseTool;

    const decision = await ask(canUseTool, name);

    return { decision, audit };
};

Deno.test("WebSearch is allowed under the default policy and audited as egress", async () => {
    const { decision, audit } = await permission({}, "WebSearch");

    assertEquals(decision, { behavior: "allow" });
    assertEquals(audit.entries().map((e) => [e.tool, e.effect_class, e.outcome, e.turn_id]), [
        ["WebSearch", "egress", "allowed", "turn-1"],
    ]);
});

Deno.test("WebSearch is denied when the policy denies it", async () => {
    const policy: Policy = { ...defaultPolicy, tools: { WebSearch: "deny" } };

    const { decision } = await permission({ policy }, "WebSearch");

    assertEquals(decision?.behavior, "deny");
});

Deno.test("a tool outside the web tools is denied", async () => {
    const { decision, audit } = await permission({}, "Bash");

    assertEquals(decision, { behavior: "deny", message: "Bash is not available" });
    assertEquals(audit.entries(), []);
});

Deno.test("a cancelled authorization is denied as Cancelled", async () => {
    const controller = new AbortController();
    const { calls, brain } = setup();
    await collect(brain.stream(turn(controller.signal)));
    controller.abort(new Error("stop"));

    const canUseTool = calls[0].options?.canUseTool as CanUseTool;
    const decision = await ask(canUseTool, "WebSearch", controller.signal);

    assertEquals(decision, { behavior: "deny", message: "Cancelled" });
});

Deno.test("gateway tools from the in-process server are allowed, anything else is denied", async () => {
    const { calls, brain, audit } = setup();
    await collect(brain.stream(turn()));
    const canUseTool = calls[0].options?.canUseTool as CanUseTool;
    const signal = new AbortController().signal;
    const sdkServer = { name: "lares", source: "sdk" } as const;

    const known = await ask(canUseTool, "mcp__lares__calculator", signal, sdkServer);
    const unknown = await ask(canUseTool, "mcp__lares__nope", signal, sdkServer);
    const foreign = await ask(canUseTool, "mcp__lares__calculator", signal, {
        name: "lares",
        source: "project",
    });
    const unsourced = await ask(canUseTool, "mcp__lares__calculator", signal);

    assertEquals(known, { behavior: "allow" });
    assertEquals(unknown?.behavior, "deny");
    assertEquals(foreign?.behavior, "deny");
    assertEquals(unsourced?.behavior, "deny");
    assertEquals(audit.entries(), []);
});

const slowTools = async (name: string, policy?: Policy, mcp = false) => {
    const { calls, brain } = setup({ policy });
    let slow = 0;

    await collect(brain.stream({ ...turn(), onSlowTool: () => slow++ }));

    const canUseTool = calls[0].options?.canUseTool as CanUseTool;

    await ask(
        canUseTool,
        name,
        undefined,
        mcp ? { name: "lares", source: "sdk" } : undefined,
    );

    return slow;
};

Deno.test("onSlowTool is called for an allowed WebSearch", async () => {
    assertEquals(await slowTools("WebSearch"), 1);
});

Deno.test("onSlowTool is not called for a denied WebSearch", async () => {
    const policy: Policy = { ...defaultPolicy, tools: { WebSearch: "deny" } };

    assertEquals(await slowTools("WebSearch", policy), 0);
});

Deno.test("onSlowTool is not called for a gateway tool", async () => {
    assertEquals(await slowTools("mcp__lares__calculator", undefined, true), 0);
});

Deno.test("an authorization that fails is denied with the failure message", async () => {
    const failing = {
        tools: [],
        call: () => Promise.reject(new Error("unused")),
        authorize: () => Promise.reject(new Error("audit down")),
    } as ToolGateway;
    const calls: Call[] = [];
    const { run } = fakeQuery(calls, [result("success")]);
    const brain = agentSdkBrain({ gateway: failing, sdk: fakeSdk(run).sdk });
    await collect(brain.stream(turn()));

    const canUseTool = calls[0].options?.canUseTool as CanUseTool;
    const decision = await ask(canUseTool, "WebSearch");

    assertEquals(decision, {
        behavior: "deny",
        message: "The permission check for WebSearch failed",
    });
});
