import { assertEquals, assertRejects } from "@std/assert";
import { memoryAudit } from "../tools/audit.ts";
import { toolGateway } from "../tools/gateway.ts";
import { agentSdkBrain, type Sdk } from "./agent_sdk.ts";
import type { Aside, BrainConversation, SessionOptions } from "./conversations.ts";
import { type InterruptBehaviour, result, scriptedSdk, text, wait } from "./test_sdk.ts";

const gateway = toolGateway({
    sources: [[]],
    audit: memoryAudit(),
    confirm: () => Promise.resolve(false),
});

const reason = new Error("stop");

// A conversation that notes when each turn begins and releases it, what had been saved by then, and
// how often its asides were read.
const fakeConversation = (
    session: SessionOptions,
    saved: () => number = () => 0,
    asides: readonly Aside[] = [],
) => {
    const events: string[] = [];
    const reads = { count: 0 };
    const conversation: BrainConversation = {
        begin: (signal) => {
            signal.throwIfAborted();
            events.push("begin");

            return Promise.resolve({
                session,
                asides,
                asidesRead: () => reads.count++,
                release: () => events.push(`release ${saved()}`),
            });
        },
        reset: () => Promise.resolve(),
        aside: () => {},
    };

    return { conversation, events, reads };
};

const drain = async (stream: AsyncIterable<string>, onDelta?: (delta: string) => void) => {
    const deltas: string[] = [];

    for await (const delta of stream) {
        deltas.push(delta);
        onDelta?.(delta);
    }

    return deltas;
};

const turn = (signal = new AbortController().signal) =>
    ({ turn_id: "t", prompt: "p", tier: "fast", signal }) as const;

const finish = (
    _: unknown,
    queue: { push: (m: ReturnType<typeof text>) => void; end: () => void },
) => {
    queue.push(text("ok"));
    queue.push(result("success"));
    queue.end();
};

Deno.test("without a conversation the session is not saved", async () => {
    const { sdk, calls } = scriptedSdk({ start: finish });

    await drain(agentSdkBrain({ gateway, sdk }).stream(turn()));

    assertEquals(calls[0].options?.persistSession, false);
    assertEquals(calls[0].options?.sessionStore, undefined);
});

Deno.test("the conversation's session options go to the query and nothing else is saved locally", async () => {
    const store = { append: () => Promise.resolve(), load: () => Promise.resolve(null) };

    for (
        const session of [{ sessionStore: store, sessionId: "c1" }, {
            sessionStore: store,
            resume: "c1",
        }]
    ) {
        const { sdk, calls } = scriptedSdk({ start: finish });
        const { conversation } = fakeConversation(session);

        await drain(agentSdkBrain({ gateway, sdk, conversation }).stream(turn()));

        assertEquals(calls[0].options?.sessionStore, store);
        assertEquals(calls[0].options?.sessionId, "sessionId" in session ? "c1" : undefined);
        assertEquals(calls[0].options?.resume, "resume" in session ? "c1" : undefined);
        assertEquals("persistSession" in (calls[0].options ?? {}), false);
    }
});

const clock = {
    now: () => new Date("2026-12-18T12:01:00Z"),
    timeZone: "Europe/Paris",
};
const timeLine = "It's Friday, 18 December 2026 at 13:01 (Europe/Paris).";

Deno.test("the prompt starts with the local date and time, before any asides", async () => {
    const { sdk, calls } = scriptedSdk({ start: finish });
    const { conversation } = fakeConversation({ sessionId: "c1" }, undefined, [
        { user: "turn off the light", reply: "Done." },
    ]);

    await drain(agentSdkBrain({ gateway, sdk, conversation, ...clock }).stream(turn()));

    const prompt = String(calls[0].prompt);
    assertEquals(prompt.startsWith(`${timeLine}\n\nSince your last reply`), true);
});

Deno.test("the prompt starts with the asides the conversation held, and is the user's text without any", async () => {
    const cases = [
        {
            asides: [{ user: "turn off the light", reply: "Done." }],
            prompt: [
                timeLine,
                "",
                "Since your last reply, Home Assistant answered these requests itself:",
                "User: turn off the light",
                "Home Assistant: Done.",
                "",
                "p",
            ].join("\n"),
        },
        { asides: [], prompt: `${timeLine}\n\np` },
    ];

    for (const { asides, prompt } of cases) {
        const { sdk, calls } = scriptedSdk({ start: finish });
        const { conversation, reads } = fakeConversation({ sessionId: "c1" }, undefined, asides);

        await drain(agentSdkBrain({ gateway, sdk, conversation, ...clock }).stream(turn()));

        assertEquals(calls[0].prompt, prompt);
        assertEquals(reads.count, 1);
    }
});

Deno.test("the conversation is released once the query has been closed and saved", async () => {
    const scripted = scriptedSdk({ start: finish });
    const { conversation, events } = fakeConversation(
        { sessionId: "c1" },
        () => scripted.count.saved,
    );

    await drain(agentSdkBrain({ gateway, sdk: scripted.sdk, conversation }).stream(turn()));

    assertEquals(events, ["begin", "release 1"]);
    assertEquals(scripted.count.closed, 1);
});

Deno.test("cancelling interrupts the query, waits for the save, and rejects with the reason", async () => {
    const scripted = scriptedSdk({ start: (_, queue) => queue.push(text("a")) });
    const { conversation, events } = fakeConversation(
        { sessionId: "c1" },
        () => scripted.count.saved,
    );
    const controller = new AbortController();
    const brain = agentSdkBrain({ gateway, sdk: scripted.sdk, conversation });

    const error = await assertRejects(() =>
        drain(brain.stream(turn(controller.signal)), () => controller.abort(reason))
    );

    assertEquals(error, reason);
    assertEquals(scripted.count.interrupted, 1);
    assertEquals(scripted.calls[0].options?.abortController?.signal.aborted, false);
    assertEquals(events, ["begin", "release 1"]);
});

Deno.test("cancelling without a conversation interrupts too", async () => {
    const scripted = scriptedSdk({ start: (_, queue) => queue.push(text("a")) });
    const controller = new AbortController();
    const brain = agentSdkBrain({ gateway, sdk: scripted.sdk });

    const error = await assertRejects(() =>
        drain(brain.stream(turn(controller.signal)), () => controller.abort(reason))
    );

    assertEquals(error, reason);
    assertEquals(scripted.count.interrupted, 1);
    assertEquals(scripted.calls[0].options?.abortController?.signal.aborted, false);
});

const cancelled = async (interrupt: InterruptBehaviour) => {
    const scripted = scriptedSdk({ interrupt, start: (_, queue) => queue.push(text("a")) });
    const { conversation, events } = fakeConversation(
        { sessionId: "c1" },
        () => scripted.count.saved,
    );
    const controller = new AbortController();
    const brain = agentSdkBrain({
        gateway,
        sdk: scripted.sdk,
        conversation,
        interruptTimeoutMs: 5,
    });

    const error = await assertRejects(() =>
        drain(brain.stream(turn(controller.signal)), () => controller.abort(reason))
    );

    return { error, events, call: scripted.calls[0] };
};

Deno.test("if the interrupt fails the SDK is aborted with the reason", async () => {
    const { error, events, call } = await cancelled("reject");

    assertEquals(error, reason);
    assertEquals(call.options?.abortController?.signal.reason, reason);
    assertEquals(events, ["begin", "release 1"]);
});

Deno.test("if no result comes in time the SDK is aborted with the reason", async () => {
    const { error, events, call } = await cancelled("silent");

    assertEquals(error, reason);
    assertEquals(call.options?.abortController?.signal.reason, reason);
    assertEquals(events, ["begin", "release 1"]);
});

Deno.test("a turn aborted while waiting for its conversation never starts the SDK", async () => {
    const scripted = scriptedSdk({ start: finish });
    const controller = new AbortController();
    const conversation: BrainConversation = {
        begin: (signal) =>
            new Promise((_, reject) =>
                signal.addEventListener("abort", () => reject(signal.reason))
            ),
        reset: () => Promise.resolve(),
        aside: () => {},
    };
    const brain = agentSdkBrain({ gateway, sdk: scripted.sdk, conversation });

    const pending = assertRejects(() => drain(brain.stream(turn(controller.signal))));
    controller.abort(reason);

    assertEquals(await pending, reason);
    assertEquals(scripted.calls.length, 0);
});

Deno.test("a turn aborted just as it gets its conversation releases it without starting the SDK", async () => {
    const scripted = scriptedSdk({ start: finish });
    const controller = new AbortController();
    const events: string[] = [];
    const conversation: BrainConversation = {
        begin: () => {
            controller.abort(reason);

            return Promise.resolve({
                session: { sessionId: "c1" },
                asides: [],
                asidesRead: () => events.push("asides read"),
                release: () => events.push("release"),
            });
        },
        reset: () => Promise.resolve(),
        aside: () => {},
    };
    const brain = agentSdkBrain({ gateway, sdk: scripted.sdk, conversation });

    const error = await assertRejects(() => drain(brain.stream(turn(controller.signal))));

    assertEquals(error, reason);
    assertEquals(scripted.calls.length, 0);
    assertEquals(events, ["release"]);
});

Deno.test("the conversation is released when the query fails to start, fails, or is abandoned, and its asides count as read once the query started", async () => {
    const throwing = {
        ...scriptedSdk().sdk,
        query: () => {
            throw new Error("no binary");
        },
    } as Sdk;
    const failing = scriptedSdk({ start: (_, queue) => queue.push(result("error_max_turns")) });
    const abandoned = scriptedSdk({ start: (_, queue) => queue.push(text("a")) });
    const cases = [
        { sdk: throwing, message: "no binary", early: false, read: 0 },
        { sdk: failing.sdk, message: "error_max_turns", early: false, read: 1 },
        { sdk: abandoned.sdk, message: "", early: true, read: 1 },
    ];

    for (const { sdk, message, early, read } of cases) {
        const { conversation, events, reads } = fakeConversation({ sessionId: "c1" });
        const stream = agentSdkBrain({ gateway, sdk, conversation }).stream(turn());

        if (early) {
            for await (const _ of stream) break;
        } else {
            await assertRejects(() => drain(stream), Error, message);
        }

        assertEquals(events, ["begin", "release 0"], message);
        assertEquals(reads.count, read, message);
    }
});

Deno.test("the fallback timer is cleared once the interrupted turn has ended", async () => {
    const scripted = scriptedSdk({ start: (_, queue) => queue.push(text("a")) });
    const controller = new AbortController();
    const brain = agentSdkBrain({ gateway, sdk: scripted.sdk, interruptTimeoutMs: 3 });

    await assertRejects(() =>
        drain(brain.stream(turn(controller.signal)), () => controller.abort(reason))
    );
    await wait(10);

    assertEquals(scripted.calls[0].options?.abortController?.signal.aborted, false);
});
