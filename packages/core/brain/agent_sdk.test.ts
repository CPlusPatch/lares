import { assertEquals, assertRejects } from "@std/assert";
import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { agentSdkBrain, textDeltas } from "./agent_sdk.ts";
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
        message({
            type: "stream_event",
            parent_tool_use_id: null,
            event: { type: "content_block_start" },
        }),
        text("ignored", "toolu_1"),
        text("lo"),
        result("success"),
    ]);

    const deltas = await collect(textDeltas(messages, new AbortController().signal));

    assertEquals(deltas, ["Hel", "lo"]);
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
    const run = ((params: Call) => {
        calls.push(params);
        const generator = source(messages) as ReturnType<typeof query>;
        generator.close = () => {
            closed++;
        };

        return generator;
    }) as typeof query;

    return { run, closed: () => closed };
};

Deno.test("each tier gets its model, and only the web tools are allowed", async () => {
    const models: Record<BrainTier, string> = { fast: "small", deep: "big" };

    for (const tier of ["fast", "deep"] as const) {
        const calls: Call[] = [];
        const { run, closed } = fakeQuery(calls, [text("hi"), result("success")]);
        const brain = agentSdkBrain({ models, query: run });

        const deltas = await collect(
            brain.stream({ prompt: "p", tier, signal: new AbortController().signal }),
        );

        assertEquals(deltas, ["hi"]);
        assertEquals(calls[0].prompt, "p");
        assertEquals(calls[0].options?.model, models[tier]);
        assertEquals(calls[0].options?.tools, ["WebSearch", "WebFetch"]);
        assertEquals(calls[0].options?.allowedTools, ["WebSearch", "WebFetch"]);
        assertEquals(calls[0].options?.permissionMode, "dontAsk");
        assertEquals(calls[0].options?.settingSources, []);
        assertEquals(closed(), 1);
    }
});

Deno.test("aborting the turn aborts the controller given to the SDK", async () => {
    const calls: Call[] = [];
    const { run } = fakeQuery(calls, [text("a"), text("b")]);
    const controller = new AbortController();
    const reason = new Error("stop");
    const brain = agentSdkBrain({ query: run });

    const error = await assertRejects(async () => {
        for await (
            const _ of brain.stream({ prompt: "p", tier: "fast", signal: controller.signal })
        ) {
            controller.abort(reason);
        }
    });

    assertEquals(error, reason);
    assertEquals(calls[0].options?.abortController?.signal.reason, reason);
});

Deno.test("a turn already aborted rejects without starting the SDK", async () => {
    const calls: Call[] = [];
    const { run } = fakeQuery(calls, [text("a")]);
    const controller = new AbortController();
    const reason = new Error("stop");
    controller.abort(reason);
    const brain = agentSdkBrain({ query: run });

    const error = await assertRejects(() =>
        collect(brain.stream({ prompt: "p", tier: "fast", signal: controller.signal }))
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
    const brain = agentSdkBrain({ query: run });

    await assertRejects(async () => {
        for await (
            const _ of brain.stream({ prompt: "p", tier: "fast", signal: controller.signal })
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
    const brain = agentSdkBrain({ query: run });

    await collect(brain.stream({ prompt: "p", tier: "fast", signal: controller.signal }));
    controller.abort();

    assertEquals(calls[0].options?.abortController?.signal.aborted, false);
});

Deno.test("an error result through the brain rejects and closes the query", async () => {
    const calls: Call[] = [];
    const { run, closed } = fakeQuery(calls, [result("error_during_execution")]);
    const brain = agentSdkBrain({ query: run });

    await assertRejects(
        () =>
            collect(
                brain.stream({ prompt: "p", tier: "fast", signal: new AbortController().signal }),
            ),
        Error,
        "error_during_execution",
    );

    assertEquals(closed(), 1);
});
