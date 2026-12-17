import type { CoreMessage, TurnStateName } from "@lares/protocol";
import { assert, assertEquals, assertInstanceOf, fail } from "@std/assert";
import type { Brain } from "../brain/brain.ts";
import { fakeBrain } from "../brain/fake.ts";
import type { Confirm } from "../tools/gateway.ts";
import { turnVoice } from "../speech/voice.ts";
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

const unlockQuestion = (language: string): string =>
    language === "fr" ? "Déverrouiller\u00a0?" : "Unlock?";

type Synthesize = Parameters<typeof turnVoice>[0]["synthesize"];

const decoder = new TextDecoder();

/** Reads each stream's whole text, waits for that stream's gate if it has one, and yields it as audio. */
const speech = (gates: (Promise<void> | undefined)[] = []) => {
    const texts: string[] = [];
    const synthesize: Synthesize = async function* (text) {
        const index = texts.push("") - 1;

        for await (const piece of text) texts[index] += piece;
        await gates[index];

        yield {
            audio: new TextEncoder().encode(texts[index]),
            rate: 22_050,
            width: 2,
            channels: 1,
        };
    };

    return { texts, synthesize };
};

const setUp = (
    brain: (confirm: Confirm, endConversation: (turn_id: string) => void) => Brain,
    options: {
        timeoutMs?: number;
        ids?: string[];
        synthesize?: Synthesize;
        defaultLanguage?: string;
    } = {},
) => {
    const sent: CoreMessage[] = [];
    const frames: string[] = [];
    const { synthesize } = options;
    const ids = options.ids ?? ["t1", "c1"];
    const defaultLanguage = options.defaultLanguage ?? "en";
    const runner = conversationRunner({
        send: (message) => sent.push(message),
        brain,
        speaker: synthesize !== undefined,
        voice: synthesize && (({ turn_id, signal }) =>
            turnVoice({
                turn_id,
                signal,
                defaultLanguage,
                synthesize,
                send: (message) => sent.push(message),
                sendAudio: (audio) => frames.push(decoder.decode(audio)),
            })),
        tier: "fast",
        transcribe: () => Promise.reject(new Error("No speech-to-text in this test.")),
        confirmationTimeoutMs: options.timeoutMs ?? 60_000,
        defaultLanguage,
        newId: () => ids.shift() ?? fail("out of ids"),
        now: () => now,
    });

    return { runner, sent, frames };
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
            { turn_id: turn.turn_id, tool: "unlock", question: unlockQuestion, input: {} },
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

Deno.test("a marked turn ends with the flag and the next turn does not", async () => {
    const { runner, sent } = setUp(
        (_confirm, end) => ({
            stream: async function* (turn) {
                if (turn.prompt === "bye") end(turn.turn_id);

                yield "ok";
            },
        }),
        { ids: ["t1", "t2"] },
    );

    runner.text("bye");
    await until(() => sent.some((m) => m.type === "turn_state" && m.state === "done"));
    runner.text("again");
    await until(() =>
        sent.filter((m) => m.type === "turn_state" && m.state === "done").length === 2
    );

    assertEquals(sent.filter((m) => m.type === "turn_state" && m.state === "done"), [
        { type: "turn_state", turn_id: "t1", state: "done", ends_conversation: true },
        state("t2", "done"),
    ]);
});

Deno.test("a failed turn never carries the flag", async () => {
    const { runner, sent } = setUp((_confirm, end) => ({
        // deno-lint-ignore require-yield
        stream: async function* (turn) {
            end(turn.turn_id);

            throw new Error("boom");
        },
    }));

    runner.text("bye");
    await until(() => sent.some((m) => m.type === "turn_state" && m.state === "failed"));

    assertEquals(sent.some((m) => m.type === "turn_state" && "ends_conversation" in m), false);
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
                    { turn_id: turn.turn_id, tool: "unlock", question: unlockQuestion, input: {} },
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
                    { turn_id: turn.turn_id, tool: "unlock", question: unlockQuestion, input: {} },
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
                { turn_id: turn.turn_id, tool: "unlock", question: unlockQuestion, input: {} },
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
        transcribe: () => Promise.reject(new Error("No speech-to-text in this test.")),
        confirmationTimeoutMs: 60_000,
        defaultLanguage: "en",
        speaker: false,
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
                { turn_id: turn.turn_id, tool: "unlock", question: unlockQuestion, input: {} },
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

const audioStart = (turn_id: string): CoreMessage => ({
    type: "audio_start",
    turn_id,
    rate: 22_050,
});

const audioStop = (turn_id: string): CoreMessage => ({ type: "audio_stop", turn_id });

const finalState = (sent: CoreMessage[], turn_id: string): string | undefined => {
    const last = sent.findLast((m) => m.type === "turn_state" && m.turn_id === turn_id);

    return last?.type === "turn_state" ? last.state : undefined;
};

Deno.test("done waits for the audio, and the turn stays replying meanwhile", async () => {
    const release = Promise.withResolvers<void>();
    const { synthesize, texts } = speech([release.promise]);
    const { runner, sent, frames } = setUp(() => fakeBrain(() => ["Hello ", "world"]), {
        synthesize,
    });

    runner.text("hi");
    await until(() => sent.length === 4 && texts.length === 1);
    await sleep(20);

    assertEquals(sent, [
        state("t1", "thinking"),
        state("t1", "replying"),
        delta("t1", "Hello "),
        delta("t1", "world"),
    ]);

    release.resolve();
    await until(() => finalState(sent, "t1") === "done");

    assertEquals(texts, ["Hello world"]);
    assertEquals(frames, ["Hello world"]);
    assertEquals(sent.slice(4), [audioStart("t1"), audioStop("t1"), state("t1", "done")]);
});

Deno.test("text while speaking cancels the audio, and the next turn's audio follows cancelled", async () => {
    const release = Promise.withResolvers<void>();
    const { synthesize, texts } = speech([release.promise]);
    const { runner, sent, frames } = setUp(() => fakeBrain((turn) => [turn.prompt]), {
        synthesize,
        ids: ["t1", "t2"],
    });

    runner.text("one");
    await until(() => texts.length === 1);
    runner.text("two");
    await until(() => finalState(sent, "t2") === "done");
    release.resolve();
    await sleep(20);

    assertEquals(sent, [
        state("t1", "thinking"),
        state("t1", "replying"),
        delta("t1", "one"),
        state("t1", "cancelled"),
        state("t2", "thinking"),
        state("t2", "replying"),
        delta("t2", "two"),
        audioStart("t2"),
        audioStop("t2"),
        state("t2", "done"),
    ]);
    assertEquals(frames, ["two"]);
});

Deno.test("a question is spoken after a newline and ends its stream", async () => {
    const { synthesize, texts } = speech();
    const { runner, sent } = setUp((confirm) => ({
        stream: async function* (turn) {
            yield "Let me check. ";

            const approved = await confirm(
                { turn_id: turn.turn_id, tool: "unlock", question: unlockQuestion, input: {} },
                turn.signal,
            );

            yield approved ? "Unlocked." : "Left it.";
        },
    }), { synthesize });

    runner.text("open");
    await until(() => sent.some((m) => m.type === "audio_stop"));

    assertEquals(texts, ["Let me check. \nUnlock?"]);
    assertEquals(sent.map((m) => m.type), [
        "turn_state",
        "turn_state",
        "reply_delta",
        "turn_state",
        "confirmation_request",
        "audio_start",
        "audio_stop",
    ]);

    runner.answer("c1", true);
    await until(() => finalState(sent, "t1") === "done");

    assertEquals(texts, ["Let me check. \nUnlock?", "Unlocked."]);
    assertEquals(sent.slice(-4), [
        delta("t1", "Unlocked."),
        audioStart("t1"),
        audioStop("t1"),
        state("t1", "done"),
    ]);
});

Deno.test("an unclear answer asks the question again, and it is spoken again", async () => {
    const { synthesize, texts } = speech();
    const { runner, sent } = setUp(asking, { synthesize, ids: ["t1", "c1", "t2"] });

    runner.text("open");
    await until(() => texts.length === 1 && sent.some((m) => m.type === "audio_stop"));
    runner.text("maybe");
    await until(() =>
        texts.length === 2 && sent.filter((m) => m.type === "audio_stop").length === 2
    );

    assertEquals(texts, ["\nUnlock?", "\nUnlock?"]);
});

Deno.test("a brain failure is spoken, and failed follows the audio", async () => {
    const release = Promise.withResolvers<void>();
    const { synthesize, texts } = speech([release.promise]);
    const { runner, sent } = setUp(() => ({
        stream: async function* () {
            yield "Partial.";

            throw new Error("secret");
        },
    }), { synthesize });

    runner.text("hi");
    await until(() => texts.length === 1);
    await sleep(20);

    assert(!sent.some((m) => m.type === "error"));

    release.resolve();
    await until(() => finalState(sent, "t1") === "failed");

    assertEquals(texts, ["Partial.\nI couldn't answer that. Please try again."]);
    assertEquals(sent.slice(-4).map((m) => m.type), [
        "audio_start",
        "audio_stop",
        "error",
        "turn_state",
    ]);
});

Deno.test("a speech failure sends speech_unavailable and the turn still ends done", async () => {
    const { runner, sent } = setUp(() => fakeBrain(() => ["Hello"]), {
        synthesize: () => ({
            [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error("down")) }),
        }),
    });

    runner.text("hi");
    await until(() => finalState(sent, "t1") === "done");

    assertEquals(sent.map((m) => m.type === "error" ? m.code : m.type), [
        "turn_state",
        "turn_state",
        "reply_delta",
        "speech_unavailable",
        "turn_state",
    ]);
});

Deno.test("closing the session while speaking sends nothing more", async () => {
    const release = Promise.withResolvers<void>();
    const { synthesize, texts } = speech([release.promise]);
    const { runner, sent } = setUp(() => fakeBrain(() => ["Hello"]), { synthesize });

    runner.text("hi");
    await until(() => texts.length === 1);
    runner.close();
    release.resolve();
    await sleep(20);

    assertEquals(sent.map((m) => m.type), ["turn_state", "turn_state", "reply_delta"]);
});

const questionIn = (sent: CoreMessage[]): string | undefined => {
    const message = sent.find((m) => m.type === "confirmation_request");

    return message?.type === "confirmation_request" ? message.question : undefined;
};

const errorIn = (sent: CoreMessage[]): string | undefined => {
    const message = sent.find((m) => m.type === "error");

    return message?.type === "error" ? message.message : undefined;
};

const failing = (): Brain => ({
    // deno-lint-ignore require-yield
    stream: async function* () {
        throw new Error("secret");
    },
});

Deno.test("a typed turn's confirmation question comes in the default language", async () => {
    const { runner, sent } = setUp(asking, { defaultLanguage: "fr" });

    runner.text("unlock");
    await until(() => questionIn(sent) !== undefined);

    assertEquals(questionIn(sent), "Déverrouiller\u00a0?");
});

Deno.test("a language without lines gets the English ones", async () => {
    const { runner, sent } = setUp(asking, { defaultLanguage: "de" });

    runner.text("unlock");
    await until(() => questionIn(sent) !== undefined);

    assertEquals(questionIn(sent), "Unlock?");
});

Deno.test("a failed typed turn says so in the default language, or in English", async () => {
    const french = setUp(failing, { defaultLanguage: "fr" });
    const english = setUp(failing);

    french.runner.text("hi");
    english.runner.text("hi");
    await until(() => errorIn(french.sent) !== undefined && errorIn(english.sent) !== undefined);

    assertEquals(errorIn(french.sent), "Je n'ai pas pu répondre. Veuillez réessayer.");
    assertEquals(errorIn(english.sent), "I couldn't answer that. Please try again.");
});

Deno.test("a failed spoken line comes in the default language", async () => {
    const { synthesize, texts } = speech();
    const { runner, sent } = setUp(failing, { synthesize, defaultLanguage: "fr" });

    runner.text("hi");
    await until(() => finalState(sent, "t1") === "failed");

    assertEquals(texts, ["\nJe n'ai pas pu répondre. Veuillez réessayer."]);
});
