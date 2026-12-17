import type { CoreMessage } from "@lares/protocol";
import { assert, assertEquals, fail } from "@std/assert";
import type { Brain } from "../brain/brain.ts";
import { fakeBrain } from "../brain/fake.ts";
import { turnVoice } from "../speech/voice.ts";
import type { Confirm } from "../tools/gateway.ts";
import { conversationRunner } from "./runner.ts";
import type { Transcribe } from "./utterance.ts";

const until = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 1000 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert(condition(), "timed out waiting");
};

const doneOf = (sent: CoreMessage[], turn_id: string): CoreMessage | undefined =>
    sent.find((m) => m.type === "turn_state" && m.turn_id === turn_id && m.state === "done");

const replyOf = (sent: CoreMessage[], turn_id: string): string =>
    sent.flatMap((m) => m.type === "reply_delta" && m.turn_id === turn_id ? [m.text] : [])
        .join("");

const setUp = (options: {
    brain?: (confirm: Confirm) => Brain;
    startOver?: (signal: AbortSignal) => Promise<void>;
    transcribe?: Transcribe;
    ids?: string[];
    defaultLanguage?: string;
    speaker?: boolean;
} = {}) => {
    const sent: CoreMessage[] = [];
    const spoken: string[] = [];
    const prompts: string[] = [];
    const ids = options.ids ?? ["t1", "t2", "t3"];
    const defaultLanguage = options.defaultLanguage ?? "en";
    const runner = conversationRunner({
        send: (message) => sent.push(message),
        brain: options.brain ?? (() =>
            fakeBrain((turn) => {
                prompts.push(turn.prompt);

                return [`heard ${turn.prompt}`];
            })),
        voice: ({ turn_id, signal }) =>
            turnVoice({
                turn_id,
                signal,
                defaultLanguage,
                send: (message) => sent.push(message),
                sendAudio: () => {},
                synthesize: async function* (text) {
                    let said = "";

                    for await (const piece of text) said += piece;
                    spoken.push(said);

                    yield { audio: new Uint8Array([1, 2]), rate: 22_050, width: 2, channels: 1 };
                },
            }),
        tier: "fast",
        transcribe: options.transcribe ?? (() => Promise.reject(new Error("no speech"))),
        confirmationTimeoutMs: 60_000,
        defaultLanguage,
        speaker: options.speaker ?? false,
        startOver: options.startOver,
        newId: () => ids.shift() ?? fail("out of ids"),
    });

    return { runner, sent, spoken, prompts };
};

const speakingBrain = (confirm: Confirm): Brain => ({
    stream: async function* (turn) {
        const approved = await confirm(
            { turn_id: turn.turn_id, tool: "unlock", question: () => "Unlock?", input: {} },
            turn.signal,
        );

        yield approved ? "unlocked" : "kept locked";
    },
});

Deno.test("a typed stop ends the conversation without calling the brain or speaking", async () => {
    const { runner, sent, spoken, prompts } = setUp();

    runner.text("Stop.");
    await until(() => doneOf(sent, "t1") !== undefined);

    assertEquals(prompts, []);
    assertEquals(doneOf(sent, "t1"), {
        type: "turn_state",
        turn_id: "t1",
        state: "done",
        ends_conversation: true,
    });
    assertEquals(sent.some((m) => m.type === "reply_delta" || m.type === "audio_start"), false);
    assertEquals(spoken, []);
});

Deno.test("a spoken stop is handled the same way", async () => {
    const transcribe: Transcribe = async (audio) => {
        for await (const _ of audio);

        return { text: "Stop." };
    };
    const { runner, sent, spoken, prompts } = setUp({ transcribe });

    runner.wake();
    runner.audio(new Uint8Array([1, 2]));
    runner.endUtterance();
    await until(() => doneOf(sent, "t1") !== undefined);

    assertEquals(prompts, []);
    assertEquals(doneOf(sent, "t1"), {
        type: "turn_state",
        turn_id: "t1",
        state: "done",
        ends_conversation: true,
    });
    assertEquals(spoken, []);
});

Deno.test("repeat says the last reply again, aloud", async () => {
    const { runner, sent, spoken, prompts } = setUp();

    runner.text("the time");
    await until(() => doneOf(sent, "t1") !== undefined);
    runner.text("Repeat that");
    await until(() => doneOf(sent, "t2") !== undefined);

    assertEquals(prompts, ["the time"]);
    assertEquals(replyOf(sent, "t2"), "heard the time");
    assertEquals(spoken, ["heard the time", "heard the time"]);
});

Deno.test("repeat with nothing said yet answers with a fixed line in the turn's language", async () => {
    const english = setUp();

    english.runner.text("repeat");
    await until(() => doneOf(english.sent, "t1") !== undefined);

    const french = setUp({ defaultLanguage: "fr" });

    french.runner.text("répète");
    await until(() => doneOf(french.sent, "t1") !== undefined);

    assertEquals(replyOf(english.sent, "t1"), "I haven't said anything yet.");
    assertEquals(replyOf(french.sent, "t1"), "Je n'ai encore rien dit.");
    assertEquals(english.prompts, []);
});

Deno.test("a failed turn does not become the reply to repeat", async () => {
    let calls = 0;
    const brain = (): Brain => ({
        stream: async function* () {
            if (++calls === 1) throw new Error("boom");

            yield "unused";
        },
    });
    const { runner, sent } = setUp({ brain });

    runner.text("hello");
    await until(() => sent.some((m) => m.type === "turn_state" && m.state === "failed"));
    runner.text("repeat");
    await until(() => doneOf(sent, "t2") !== undefined);

    assertEquals(replyOf(sent, "t2"), "I haven't said anything yet.");
});

Deno.test("start over calls startOver, says the line and skips the brain", async () => {
    const started: AbortSignal[] = [];
    const { runner, sent, prompts } = setUp({
        startOver: (signal) => {
            started.push(signal);

            return Promise.resolve();
        },
    });

    runner.text("Start over");
    await until(() => doneOf(sent, "t1") !== undefined);

    assertEquals(started.length, 1);
    assertEquals(replyOf(sent, "t1"), "Very well, a fresh start.");
    assertEquals(prompts, []);
});

Deno.test("start over without the option goes to the brain", async () => {
    const { runner, sent, prompts } = setUp();

    runner.text("start over");
    await until(() => doneOf(sent, "t1") !== undefined);

    assertEquals(prompts, ["start over"]);
});

Deno.test("a startOver that rejects fails the turn", async () => {
    const { runner, sent, prompts } = setUp({ startOver: () => Promise.reject(new Error("db")) });

    runner.text("start over");
    await until(() => sent.some((m) => m.type === "turn_state" && m.state === "failed"));

    assertEquals(prompts, []);
});

const volumesOf = (sent: CoreMessage[]): CoreMessage[] => sent.filter((m) => m.type === "volume");

Deno.test("louder and quieter change the volume before done, without the brain", async () => {
    const { runner, sent, prompts } = setUp({ speaker: true });

    runner.text("Louder");
    await until(() => doneOf(sent, "t1") !== undefined);
    runner.text("Moins fort");
    await until(() => doneOf(sent, "t2") !== undefined);
    runner.text("quieter");
    await until(() => doneOf(sent, "t3") !== undefined);

    assertEquals(volumesOf(sent), [
        { type: "volume", turn_id: "t1", change: "up" },
        { type: "volume", turn_id: "t2", change: "down" },
        { type: "volume", turn_id: "t3", change: "down" },
    ]);
    assert(
        sent.findIndex((m) => m.type === "volume") <
            sent.indexOf(doneOf(sent, "t1") as CoreMessage),
    );
    assertEquals(prompts, []);
    assertEquals(sent.some((m) => m.type === "reply_delta"), false);
    assertEquals(doneOf(sent, "t1"), { type: "turn_state", turn_id: "t1", state: "done" });
});

Deno.test("louder without a speaker says so and sends no volume", async () => {
    const { runner, sent, prompts } = setUp();

    runner.text("louder");
    await until(() => doneOf(sent, "t1") !== undefined);

    assertEquals(replyOf(sent, "t1"), "There's no speaker here to adjust.");
    assertEquals(volumesOf(sent), []);
    assertEquals(prompts, []);
});

Deno.test("repeat after a volume change repeats the previous brain reply", async () => {
    const { runner, sent } = setUp({ speaker: true });

    runner.text("the time");
    await until(() => doneOf(sent, "t1") !== undefined);
    runner.text("louder");
    await until(() => doneOf(sent, "t2") !== undefined);
    runner.text("repeat");
    await until(() => doneOf(sent, "t3") !== undefined);

    assertEquals(replyOf(sent, "t3"), "heard the time");
});

Deno.test("a stop that answers a pending confirmation is a no, not a control word", async () => {
    const { runner, sent } = setUp({ brain: speakingBrain });

    runner.text("unlock");
    await until(() => sent.some((m) => m.type === "confirmation_request"));
    runner.text("stop");
    await until(() => doneOf(sent, "t1") !== undefined);

    assertEquals(replyOf(sent, "t1"), "kept locked");
    assertEquals(doneOf(sent, "t1"), {
        type: "turn_state",
        turn_id: "t1",
        state: "done",
    });
});
