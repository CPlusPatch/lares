import type { CoreMessage } from "@lares/protocol";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { agentSdkBrain, type Sdk } from "./brain/agent_sdk.ts";
import type { Brain } from "./brain/brain.ts";
import type { BrainConversation } from "./brain/conversations.ts";
import { type Call, result, scriptedSdk, text, wait } from "./brain/test_sdk.ts";
import { loadConfig } from "./config/load.ts";
import { createCore } from "./core.ts";
import type { ToolGateway } from "./tools/gateway.ts";

const config = {
    ...await loadConfig({
        env: { HOME: "/nonexistent" },
        readTextFile: () => Promise.reject(new Deno.errors.NotFound()),
    }),
    store: { path: ":memory:" },
};

/** Saves "milk", then lists the notes, and says what both returned. */
const rememberBrain = (gateway: ToolGateway): Brain => ({
    stream: async function* (turn) {
        const context = { turn_id: turn.turn_id, signal: turn.signal };
        const calls = [
            { name: "remember", input: { text: "milk", pinned: false } },
            { name: "recall", input: { query: "" } },
        ];

        for (const { name, input } of calls) {
            const result = await gateway.call(name, input, context);

            yield result.ok ? result.text : result.error;
        }
    },
});

/** Ends the conversation through the gateway, then says goodbye. */
const goodbyeBrain = (gateway: ToolGateway): Brain => ({
    stream: async function* (turn) {
        const context = { turn_id: turn.turn_id, signal: turn.signal };
        const result = await gateway.call("end_conversation", {}, context);

        yield result.ok ? "Of course." : result.error;
    },
});

const until = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 1000 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert(condition(), "timed out waiting");
};

const ask = async (approved: boolean) => {
    const core = createCore({ config, brain: rememberBrain });
    const sent: CoreMessage[] = [];
    const session = core.openSession({ device: "kitchen", send: (message) => sent.push(message) });

    session.text("remember milk");
    await until(() => sent.some((m) => m.type === "confirmation_request"));

    const asked = sent.find((m) => m.type === "confirmation_request");
    assert(asked?.type === "confirmation_request");
    session.answer(asked.confirmation_id, approved);
    await until(() => sent.some((m) => m.type === "turn_state" && m.state === "done"));

    const replies = sent.flatMap((m) => m.type === "reply_delta" ? [m.text] : []);
    const rows = core.audit.recent(10);
    await core.close();

    return { asked, replies, rows };
};

Deno.test("an approved remember is confirmed, saved and audited", async () => {
    const { asked, replies, rows } = await ask(true);

    assertEquals(asked.question, 'Should I remember "milk"?');
    assertStringIncludes(replies[0], "Saved note");
    assertStringIncludes(replies[1], "milk");
    assertEquals(rows.length, 1);
    assertEquals(rows[0].tool, "remember");
    assertEquals(rows[0].outcome, "ok");
    assertEquals(rows[0].approved, true);
});

Deno.test("a declined remember saves nothing and is audited", async () => {
    const { replies, rows } = await ask(false);

    assertStringIncludes(replies[0], "declined");
    assertEquals(replies[1], "No notes found.");
    assertEquals(rows.length, 1);
    assertEquals(rows[0].outcome, "declined");
    assertEquals(rows[0].approved, false);
});

Deno.test("end_conversation marks the turn's done message", async () => {
    const core = createCore({ config, brain: goodbyeBrain });
    const sent: CoreMessage[] = [];
    const session = core.openSession({ device: "kitchen", send: (message) => sent.push(message) });

    session.text("thanks, that's all");
    await until(() => sent.some((m) => m.type === "turn_state" && m.state === "done"));
    await core.close();

    const done = sent.find((m) => m.type === "turn_state" && m.state === "done");
    assertEquals(done?.type === "turn_state" && done.ends_conversation, true);
});

Deno.test("closing the core closes its open sessions", async () => {
    const core = createCore({ config, brain: rememberBrain });
    const sent: CoreMessage[] = [];
    const session = core.openSession({ device: "kitchen", send: (message) => sent.push(message) });

    await core.close();
    session.text("hello");

    assertEquals(sent, []);
});

const sdkBrain = (sdk: Sdk) => (gateway: ToolGateway, conversation: BrainConversation): Brain =>
    agentSdkBrain({ gateway, conversation, sdk });

const keyOf = (call: Call) => ({
    projectKey: "p",
    sessionId: call.options?.sessionId ?? call.options?.resume ?? "",
});

/** Runs the turns in order, each on a new session of its device, and says how each began. */
const converse = async (
    scope: "device" | "house",
    turns: readonly string[],
    texts: readonly string[] = [],
): Promise<string[]> => {
    const scripted = scriptedSdk({
        start: (call, queue) => {
            // The real SDK saves the user message of the turn.
            void call.options?.sessionStore?.append(keyOf(call), [{
                type: "user",
                uuid: crypto.randomUUID(),
            }]);
            queue.push(text("ok"));
            queue.push(result("success"));
            queue.end();
        },
    });
    const core = createCore({
        config: { ...config, conversation: { scope, idle_timeout_min: 240 } },
        brain: sdkBrain(scripted.sdk),
    });

    for (const [index, device] of turns.entries()) {
        const sent: CoreMessage[] = [];
        const session = core.openSession({ device, send: (message) => sent.push(message) });

        session.text(texts[index] ?? "hello");
        await until(() => sent.some((m) => m.type === "turn_state" && m.state === "done"));
        session.close();
    }
    await core.close();

    return scripted.calls.map((call) => call.options?.resume ? "resume" : "new");
};

Deno.test("a device resumes its conversation on a later session, and another device starts its own", async () => {
    assertEquals(await converse("device", ["kitchen", "kitchen", "garage", "kitchen"]), [
        "new",
        "resume",
        "new",
        "resume",
    ]);
});

Deno.test("with the house scope every device continues the same conversation", async () => {
    assertEquals(await converse("house", ["kitchen", "garage", "kitchen"]), [
        "new",
        "resume",
        "resume",
    ]);
});

Deno.test("start over makes the next turn begin a new conversation, without a brain turn of its own", async () => {
    const calls = await converse("device", ["kitchen", "kitchen", "kitchen"], [
        "hello",
        "start over",
        "hello",
    ]);

    assertEquals(calls, ["new", "new"]);
});

Deno.test("closing the core waits for a cancelled turn to be saved before closing the database", async () => {
    let saved = false;
    const scripted = scriptedSdk({
        start: (_, queue) => queue.push(text("a")),
        save: async (call) => {
            await wait(10);
            await call.options?.sessionStore?.append(keyOf(call), [{
                type: "assistant",
                uuid: "a1",
            }]);
            saved = true;
        },
    });
    const core = createCore({ config, brain: sdkBrain(scripted.sdk) });
    const session = core.openSession({ device: "kitchen", send: () => {} });

    session.text("hello");
    await until(() => scripted.calls.length > 0);
    await core.close();

    assertEquals(saved, true);
    assertEquals(scripted.count.interrupted, 1);
});
