import type { CoreMessage, TurnStateName } from "@lares/protocol";
import { assert, assertEquals, assertInstanceOf, fail } from "@std/assert";
import type { Brain } from "../brain/brain.ts";
import { fakeBrain } from "../brain/fake.ts";
import type { Confirm } from "../tools/gateway.ts";
import { conversationRunner } from "./runner.ts";

const now = new Date("2026-01-01T00:00:00Z");

const state = (turn_id: string, name: TurnStateName): CoreMessage => ({
    type: "turn_state",
    turn_id,
    state: name,
});

const delta = (turn_id: string, text: string): CoreMessage => ({
    type: "reply_delta",
    turn_id,
    text,
});

const request = (confirmation_id: string, timeoutMs: number): CoreMessage => ({
    type: "confirmation_request",
    turn_id: "t1",
    confirmation_id,
    question: "Unlock?",
    expires_at: new Date(now.getTime() + timeoutMs).toISOString(),
});

const setUp = (
    brain: (confirm: Confirm) => Brain,
    options: { timeoutMs?: number; ids?: string[] } = {},
) => {
    const sent: CoreMessage[] = [];
    const ids = options.ids ?? ["t1", "c1"];
    const runner = conversationRunner({
        send: (message) => sent.push(message),
        brain,
        tier: "fast",
        confirmationTimeoutMs: options.timeoutMs ?? 60_000,
        newId: () => ids.shift() ?? fail("out of ids"),
        now: () => now,
    });

    return { runner, sent };
};

const until = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 1000 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert(condition(), "timed out waiting");
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const asking = (confirm: Confirm): Brain => ({
    stream: async function* (turn) {
        const approved = await confirm(
            { turn_id: turn.turn_id, tool: "unlock", question: "Unlock?", input: {} },
            turn.signal,
        );

        yield approved ? "yes" : "no";
    },
});

const confirmed = (
    ending: string,
): CoreMessage[] => [
    state("t1", "thinking"),
    state("t1", "confirming"),
    request("c1", 60_000),
    state("t1", "thinking"),
    state("t1", "replying"),
    delta("t1", ending),
    state("t1", "done"),
];

Deno.test("a plain turn goes thinking, replying, deltas, done", async () => {
    const { runner, sent } = setUp(() => fakeBrain(() => ["Hello ", "world"]));

    runner.text("hi");
    await until(() => sent.length === 5);

    assertEquals(sent, [
        state("t1", "thinking"),
        state("t1", "replying"),
        delta("t1", "Hello "),
        delta("t1", "world"),
        state("t1", "done"),
    ]);
});

Deno.test("cancelling mid-reply sends cancelled and nothing after it", async () => {
    const { runner, sent } = setUp(() => fakeBrain(() => ["a", "b", "c"], { delayMs: 20 }));

    runner.text("hi");
    await until(() => sent.length === 3);
    runner.cancel();
    await sleep(80);

    assertEquals(sent, [
        state("t1", "thinking"),
        state("t1", "replying"),
        delta("t1", "a"),
        state("t1", "cancelled"),
    ]);
});

Deno.test("text while replying cancels the turn and starts a new one", async () => {
    const { runner, sent } = setUp(
        () => fakeBrain((turn) => [`${turn.prompt}-1`, `${turn.prompt}-2`], { delayMs: 20 }),
        { ids: ["t1", "t2"] },
    );

    runner.text("one");
    await until(() => sent.length === 3);
    runner.text("two");
    await until(() => sent.length === 9);

    assertEquals(sent, [
        state("t1", "thinking"),
        state("t1", "replying"),
        delta("t1", "one-1"),
        state("t1", "cancelled"),
        state("t2", "thinking"),
        state("t2", "replying"),
        delta("t2", "two-1"),
        delta("t2", "two-2"),
        state("t2", "done"),
    ]);
});

Deno.test("text while thinking cancels the turn and starts a new one", async () => {
    const { runner, sent } = setUp(() => fakeBrain((turn) => [turn.prompt]), {
        ids: ["t1", "t2"],
    });

    runner.text("one");
    runner.text("two");
    await until(() => sent.length === 6);

    assertEquals(sent, [
        state("t1", "thinking"),
        state("t1", "cancelled"),
        state("t2", "thinking"),
        state("t2", "replying"),
        delta("t2", "two"),
        state("t2", "done"),
    ]);
});

Deno.test("a brain that throws sends brain_unavailable and failed, not the raw error", async () => {
    const { runner, sent } = setUp(() => ({
        stream: () => ({
            [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error("secret")) }),
        }),
    }));

    runner.text("hi");
    await until(() => sent.length === 3);

    assertEquals(sent[0], state("t1", "thinking"));
    assertEquals(sent[1].type, "error");
    assertEquals(sent[1].type === "error" && sent[1].code, "brain_unavailable");
    assert(!JSON.stringify(sent[1]).includes("secret"));
    assertEquals(sent[2], state("t1", "failed"));
});

Deno.test("an approved confirmation lets the brain go on", async () => {
    const { runner, sent } = setUp(asking);

    runner.text("open");
    await until(() => sent.length === 3);
    runner.answer("c1", true);
    await until(() => sent.length === 7);

    assertEquals(sent, confirmed("yes"));
});

Deno.test("a declined confirmation tells the brain no", async () => {
    const { runner, sent } = setUp(asking);

    runner.text("open");
    await until(() => sent.length === 3);
    runner.answer("c1", false);
    await until(() => sent.length === 7);

    assertEquals(sent, confirmed("no"));
});

Deno.test("an expired confirmation counts as no", async () => {
    const { runner, sent } = setUp(asking, { timeoutMs: 20 });

    runner.text("open");
    await until(() => sent.length === 7);

    assertEquals(sent, [
        state("t1", "thinking"),
        state("t1", "confirming"),
        request("c1", 20),
        state("t1", "thinking"),
        state("t1", "replying"),
        delta("t1", "no"),
        state("t1", "done"),
    ]);
});

Deno.test("closing during a confirmation rejects it, stops the timer and sends nothing", async () => {
    let rejection: unknown;
    const { runner, sent } = setUp((confirm) => ({
        stream: async function* (turn) {
            try {
                await confirm(
                    { turn_id: turn.turn_id, tool: "unlock", question: "Unlock?", input: {} },
                    turn.signal,
                );
            } catch (error) {
                rejection = error;
            }

            yield "late";
        },
    }));

    runner.text("open");
    await until(() => sent.length === 3);
    runner.close();
    await until(() => rejection !== undefined);
    runner.close();
    runner.text("again");
    runner.answer("c1", true);
    await sleep(20);

    assertInstanceOf(rejection, Error);
    assertEquals(sent.length, 3);
});

Deno.test("cancelling during a confirmation rejects it and the timer never fires", async () => {
    let rejection: unknown;
    const { runner, sent } = setUp((confirm) => ({
        stream: async function* (turn) {
            try {
                await confirm(
                    { turn_id: turn.turn_id, tool: "unlock", question: "Unlock?", input: {} },
                    turn.signal,
                );
            } catch (error) {
                rejection = error;
            }

            yield "late";
        },
    }), { timeoutMs: 20 });

    runner.text("open");
    await until(() => sent.length === 3);
    runner.cancel();
    await sleep(60);

    assertInstanceOf(rejection, Error);
    assertEquals(rejection.message, "Turn cancelled");
    assertEquals(sent, [
        state("t1", "thinking"),
        state("t1", "confirming"),
        request("c1", 20),
        state("t1", "cancelled"),
    ]);
});

Deno.test("a brain that confirms before its first await still sends the request in order", async () => {
    const { runner, sent } = setUp((confirm) => ({
        stream: async function* (turn) {
            const approved = await confirm(
                { turn_id: turn.turn_id, tool: "unlock", question: "Unlock?", input: {} },
                turn.signal,
            );

            yield approved ? "yes" : "no";
        },
    }));

    runner.text("open");
    await until(() => sent.length === 3);

    assertEquals(sent, [
        state("t1", "thinking"),
        state("t1", "confirming"),
        request("c1", 60_000),
    ]);
});

Deno.test("a send that throws is logged and the turn still runs", async () => {
    const sent: CoreMessage[] = [];
    let calls = 0;
    const runner = conversationRunner({
        send: (message) => {
            if (calls++ === 0) throw new Error("socket closed");
            sent.push(message);
        },
        brain: () => fakeBrain(() => ["hi"]),
        tier: "fast",
        confirmationTimeoutMs: 60_000,
        newId: () => "t1",
        now: () => now,
    });

    runner.text("hello");
    await until(() => sent.length === 3);

    assertEquals(sent, [state("t1", "replying"), delta("t1", "hi"), state("t1", "done")]);
});

Deno.test("an unknown or repeated answer does nothing", async () => {
    const { runner, sent } = setUp(asking);

    runner.text("open");
    await until(() => sent.length === 3);
    runner.answer("nope", true);
    runner.answer("c1", true);
    runner.answer("c1", false);
    await until(() => sent.length === 7);
    await sleep(20);

    assertEquals(sent, confirmed("yes"));
});

Deno.test("a confirmation left pending when the brain finishes is rejected", async () => {
    let rejection: unknown;
    const { runner, sent } = setUp((confirm) => ({
        stream: async function* (turn) {
            confirm(
                { turn_id: turn.turn_id, tool: "unlock", question: "Unlock?", input: {} },
                turn.signal,
            ).catch((error) => rejection = error);

            yield "bye";
        },
    }));

    runner.text("open");
    await until(() => rejection !== undefined);

    assertInstanceOf(rejection, Error);
    assertEquals(rejection.message, "Turn ended");
    assertEquals(sent.at(-1), state("t1", "done"));
});
