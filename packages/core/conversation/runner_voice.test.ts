import type { CoreMessage, TurnStateName } from "@lares/protocol";
import { assert, assertEquals, fail } from "@std/assert";
import type { Brain } from "../brain/brain.ts";
import { fakeBrain } from "../brain/fake.ts";
import type { Confirm } from "../tools/gateway.ts";
import { turnVoice } from "../speech/voice.ts";
import { conversationRunner } from "./runner.ts";
import type { Transcribe } from "./utterance.ts";

const unheard = "I can't hear you right now. Please try again.";

const unlockQuestion = (language: string): string =>
    language === "fr" ? "Déverrouiller\u00a0?" : "Unlock?";

const state = (turn_id: string, name: TurnStateName): CoreMessage => ({
    type: "turn_state",
    turn_id,
    state: name,
});

const transcript = (turn_id: string, text: string): CoreMessage => ({
    type: "transcript",
    turn_id,
    text,
});

const speechError = (turn_id: string): CoreMessage => ({
    type: "error",
    code: "speech_unavailable",
    message: unheard,
    turn_id,
});

const until = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 1000 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert(condition(), "timed out waiting");
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** One call of the fake `transcribe`: the frames it was given, and how the test settles it. */
type Call = {
    frames: Uint8Array[];
    signal: AbortSignal;
    audioEnded: boolean;
    resolve: (text: string, language?: string) => void;
    reject: (error: Error) => void;
};

/** A `transcribe` that reads the audio and waits for the test, and rejects when aborted. */
const fakeTranscribe = () => {
    const calls: Call[] = [];
    const transcribe: Transcribe = (audio, signal) =>
        new Promise((resolve, reject) => {
            const call: Call = {
                frames: [],
                signal,
                audioEnded: false,
                resolve: (text, language) => resolve({ text, language }),
                reject,
            };

            calls.push(call);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            (async () => {
                for await (const frame of audio) call.frames.push(frame);
                call.audioEnded = true;
            })();
        });

    return { calls, transcribe };
};

const setUp = (options: {
    transcribe: Transcribe;
    brain?: (confirm: Confirm) => Brain;
    ids?: string[];
    speaks?: boolean;
    defaultLanguage?: string;
}) => {
    const sent: CoreMessage[] = [];
    const spoken: string[] = [];
    const languages: (string | undefined)[] = [];
    const ids = options.ids ?? ["t1", "t2"];
    const defaultLanguage = options.defaultLanguage ?? "en";
    const runner = conversationRunner({
        send: (message) => sent.push(message),
        brain: options.brain ?? (() => fakeBrain((turn) => [`heard ${turn.prompt}`])),
        speaker: options.speaks ?? false,
        voice: options.speaks
            ? ({ turn_id, signal }) =>
                turnVoice({
                    turn_id,
                    signal,
                    defaultLanguage,
                    send: (message) => sent.push(message),
                    sendAudio: () => {},
                    synthesize: async function* (text, _signal, language) {
                        let said = "";

                        languages.push(language);

                        for await (const piece of text) said += piece;
                        spoken.push(said);

                        yield {
                            audio: new Uint8Array([1, 2]),
                            rate: 22_050,
                            width: 2,
                            channels: 1,
                        };
                    },
                })
            : undefined,
        tier: "fast",
        transcribe: options.transcribe,
        confirmationTimeoutMs: 60_000,
        defaultLanguage,
        newId: () => ids.shift() ?? fail("out of ids"),
    });

    return { runner, sent, spoken, languages };
};

const finalState = (sent: CoreMessage[], turn_id: string): TurnStateName | undefined => {
    const last = sent.findLast((m) => m.type === "turn_state" && m.turn_id === turn_id);

    return last?.type === "turn_state" ? last.state : undefined;
};

const frame = (...bytes: number[]): Uint8Array => new Uint8Array(bytes);

Deno.test("frames reach transcribe as they arrive and the transcript starts the turn", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent } = setUp({ transcribe });

    runner.wake();
    runner.audio(frame(1, 2));
    await until(() => calls[0]?.frames.length === 1);
    runner.audio(frame(3, 4));
    await until(() => calls[0].frames.length === 2);

    assertEquals(sent, [state("t1", "listening")]);

    runner.endUtterance();
    await until(() => calls[0].audioEnded);
    calls[0].resolve("the time");
    await until(() => finalState(sent, "t1") === "done");

    assertEquals(calls[0].frames, [frame(1, 2), frame(3, 4)]);
    assertEquals(sent, [
        state("t1", "listening"),
        state("t1", "thinking"),
        transcript("t1", "the time"),
        state("t1", "replying"),
        { type: "reply_delta", turn_id: "t1", text: "heard the time" },
        state("t1", "done"),
    ]);
});

Deno.test("a transcript that comes before the end of the audio ends the utterance first", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent } = setUp({ transcribe });

    runner.wake();
    runner.audio(frame(1, 2));
    await until(() => calls[0]?.frames.length === 1);
    calls[0].resolve("hi");
    await until(() => finalState(sent, "t1") === "done");

    runner.audio(frame(3, 4));
    await sleep(10);

    assertEquals(sent.slice(0, 3), [
        state("t1", "listening"),
        state("t1", "thinking"),
        transcript("t1", "hi"),
    ]);
    assertEquals(calls[0].frames, [frame(1, 2)]);
    assert(calls[0].audioEnded);
});

Deno.test("a failure while audio still arrives sends thinking, then the error and failed", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent } = setUp({ transcribe });

    runner.wake();
    await until(() => calls.length === 1);
    calls[0].reject(new Error("boom"));
    await until(() => finalState(sent, "t1") === "failed");

    runner.audio(frame(1, 2));
    runner.endUtterance();
    await sleep(10);

    assertEquals(sent, [
        state("t1", "listening"),
        state("t1", "thinking"),
        speechError("t1"),
        state("t1", "failed"),
    ]);
    assertEquals(calls[0].frames, []);
});

Deno.test("a failure is spoken and failed follows the audio", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent, spoken } = setUp({ transcribe, speaks: true });

    runner.wake();
    runner.endUtterance();
    await until(() => calls.length === 1);
    calls[0].reject(new Error("boom"));
    await until(() => finalState(sent, "t1") === "failed");

    assertEquals(spoken, [unheard]);
    assertEquals(sent.map((m) => m.type), [
        "turn_state",
        "turn_state",
        "audio_start",
        "audio_stop",
        "error",
        "turn_state",
    ]);
});

Deno.test("a blank transcript ends the turn as done without the brain", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const prompts: string[] = [];
    const { runner, sent } = setUp({
        transcribe,
        brain: () => fakeBrain((turn) => (prompts.push(turn.prompt), [])),
    });

    runner.wake();
    runner.endUtterance();
    await until(() => calls.length === 1);
    calls[0].resolve("  ");
    await until(() => finalState(sent, "t1") === "done");

    assertEquals(sent, [
        state("t1", "listening"),
        state("t1", "thinking"),
        transcript("t1", "  "),
        state("t1", "done"),
    ]);
    assertEquals(prompts, []);
});

Deno.test("cancelling while listening aborts the utterance and drops what follows", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent } = setUp({ transcribe });

    runner.audio(frame(9, 9));
    runner.wake();
    await until(() => calls.length === 1);
    runner.cancel();
    runner.audio(frame(1, 2));
    runner.endUtterance();
    await sleep(10);

    assert(calls[0].signal.aborted);
    assertEquals(calls[0].frames, []);
    assertEquals(sent, [state("t1", "listening"), state("t1", "cancelled")]);
});

Deno.test("cancelling while transcribing aborts the utterance and sends nothing more", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent } = setUp({ transcribe });

    runner.wake();
    runner.endUtterance();
    await until(() => calls.length === 1);
    runner.cancel("t1");
    calls[0].resolve("late");
    await sleep(10);

    assert(calls[0].signal.aborted);
    assertEquals(sent, [
        state("t1", "listening"),
        state("t1", "thinking"),
        state("t1", "cancelled"),
    ]);
});

Deno.test("a new wake replaces the utterance, and the old one settling later changes nothing", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent } = setUp({ transcribe });

    runner.wake();
    await until(() => calls.length === 1);
    runner.audio(frame(1, 2));
    runner.wake();
    await until(() => calls.length === 2);

    assert(calls[0].signal.aborted);

    calls[0].resolve("old");
    await sleep(10);
    runner.audio(frame(3, 4));
    await until(() => calls[1].frames.length === 1);

    assertEquals(calls[0].frames, [frame(1, 2)]);
    assertEquals(calls[1].frames, [frame(3, 4)]);

    runner.endUtterance();
    calls[1].resolve("new");
    await until(() => finalState(sent, "t2") === "done");

    assertEquals(sent.filter((m) => m.type === "transcript"), [transcript("t2", "new")]);
    assertEquals(sent.slice(0, 3), [
        state("t1", "listening"),
        state("t1", "cancelled"),
        state("t2", "listening"),
    ]);
});

Deno.test("60 seconds of audio end the utterance without utterance_end", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent } = setUp({ transcribe });
    const thirtySeconds = new Uint8Array(30 * 16_000 * 2);

    runner.wake();
    runner.audio(thirtySeconds);
    runner.audio(thirtySeconds.subarray(0, thirtySeconds.length - 2));

    assertEquals(sent, [state("t1", "listening")]);

    runner.audio(frame(1, 2, 3, 4));
    await until(() => calls[0].audioEnded);

    assertEquals(sent, [state("t1", "listening"), state("t1", "thinking")]);
    assertEquals(calls[0].frames.length, 3);
    assertEquals(calls[0].frames[2], frame(1, 2));

    runner.audio(frame(3, 4));
    await sleep(10);

    assertEquals(calls[0].frames.length, 3);
});

const asking = (confirm: Confirm): Brain => ({
    stream: async function* (turn) {
        const approved = await confirm(
            { turn_id: turn.turn_id, tool: "unlock", question: unlockQuestion, input: {} },
            turn.signal,
        );

        yield approved ? "unlocked" : "kept locked";
    },
});

Deno.test("a spoken yes answers the pending confirmation and the wake phrase is stripped", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent } = setUp({ transcribe, brain: asking, ids: ["t1", "c1", "t2"] });

    runner.text("unlock");
    await until(() => sent.some((m) => m.type === "confirmation_request"));
    runner.wake("hey_jarvis");
    await until(() => calls.length === 1);
    runner.audio(frame(1, 2));
    runner.endUtterance();
    await until(() => calls[0].audioEnded);
    calls[0].resolve("Hey Jarvis, yes.");
    await until(() => finalState(sent, "t1") === "done");

    assertEquals(sent.map((m) => m.type === "turn_state" ? m.state : m.type), [
        "thinking",
        "confirming",
        "confirmation_request",
        "transcript",
        "thinking",
        "replying",
        "reply_delta",
        "done",
    ]);
    assertEquals(sent.find((m) => m.type === "transcript"), transcript("t1", "yes."));
    assertEquals(sent.find((m) => m.type === "reply_delta")?.text, "unlocked");
});

Deno.test("a failed transcription of a confirmation keeps the turn going and its voice open", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent, spoken } = setUp({
        transcribe,
        brain: asking,
        ids: ["t1", "c1", "t2", "t3"],
        speaks: true,
    });

    runner.text("unlock");
    await until(() => sent.some((m) => m.type === "confirmation_request"));
    runner.wake();
    await until(() => calls.length === 1);
    calls[0].reject(new Error("boom"));
    await until(() => sent.some((m) => m.type === "error"));
    await until(() => spoken.length === 2);

    assertEquals(finalState(sent, "t1"), "confirming");
    assertEquals(sent.filter((m) => m.type === "error"), [speechError("t1")]);

    runner.text("yes");
    await until(() => finalState(sent, "t1") === "done");

    assertEquals(spoken, ["\nUnlock?", unheard, "unlocked"]);
});

Deno.test("a late yes to an answered confirmation doesn't approve the next one", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const answers: boolean[] = [];
    const askingTwice = (confirm: Confirm): Brain => ({
        stream: async function* (turn) {
            for (const tool of ["unlock", "delete"]) {
                const request = {
                    turn_id: turn.turn_id,
                    tool,
                    question: () => `${tool}?`,
                    input: {},
                };

                answers.push(await confirm(request, turn.signal));
            }

            yield "ok";
        },
    });
    const { runner, sent } = setUp({
        transcribe,
        brain: askingTwice,
        ids: ["t1", "c1", "t2", "c2"],
    });
    const questions = () => sent.filter((m) => m.type === "confirmation_request").length;

    runner.text("unlock and delete");
    await until(() => questions() === 1);
    runner.wake();
    await until(() => calls.length === 1);
    runner.answer("c1", false);
    await until(() => questions() === 2);

    const before = sent.length;

    calls[0].resolve("yes");
    await sleep(10);

    assertEquals(answers, [false]);
    assertEquals(sent.length, before);
    assertEquals(finalState(sent, "t1"), "confirming");

    runner.close();
});
Deno.test("closing the session aborts the utterance and sends nothing more", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent } = setUp({ transcribe });

    runner.wake();
    await until(() => calls.length === 1);
    runner.close();
    calls[0].resolve("late");
    runner.audio(frame(1, 2));
    runner.endUtterance();
    await sleep(10);

    assert(calls[0].signal.aborted);
    assertEquals(calls[0].frames, []);
    assertEquals(sent, [state("t1", "listening")]);
});

Deno.test("audio and an end with no utterance do nothing", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent } = setUp({ transcribe });

    runner.audio(frame(1, 2));
    runner.endUtterance();
    await sleep(10);

    assertEquals(sent, []);
    assertEquals(calls, []);
});

Deno.test("the transcript's language is the language of the turn's speech", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent, languages } = setUp({ transcribe, speaks: true });

    runner.wake();
    await until(() => calls.length === 1);
    runner.audio(frame(1, 2));
    runner.endUtterance();
    await until(() => calls[0].audioEnded);
    calls[0].resolve("Quelle heure est-il ?", "fr");
    await until(() => finalState(sent, "t1") === "done");

    assertEquals(languages, ["fr"]);
});

Deno.test("a transcript without a language leaves the turn's speech language unset", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent, languages } = setUp({ transcribe, speaks: true });

    runner.wake();
    await until(() => calls.length === 1);
    runner.audio(frame(1, 2));
    runner.endUtterance();
    await until(() => calls[0].audioEnded);
    calls[0].resolve("What time is it?");
    await until(() => finalState(sent, "t1") === "done");

    assertEquals(languages, [undefined]);
});

Deno.test("a spoken answer to a confirmation doesn't change the speech language", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent, languages } = setUp({
        transcribe,
        brain: asking,
        speaks: true,
        ids: ["t1", "c1", "t2"],
    });

    runner.text("unlock");
    await until(() => sent.some((m) => m.type === "confirmation_request"));
    runner.wake();
    await until(() => calls.length === 1);
    runner.audio(frame(1, 2));
    runner.endUtterance();
    await until(() => calls[0].audioEnded);
    calls[0].resolve("Oui.", "fr");
    await until(() => finalState(sent, "t1") === "done");

    assert(languages.length > 0);
    assertEquals(languages.filter((language) => language !== undefined), []);
});

/** Wakes the session and has `transcribe` hear `text` in `language`. */
const hear = async (
    runner: ReturnType<typeof setUp>["runner"],
    call: () => Call | undefined,
    text: string,
    language?: string,
): Promise<void> => {
    runner.wake();
    await until(() => call() !== undefined);
    runner.audio(frame(1, 2));
    runner.endUtterance();
    await until(() => call()?.audioEnded === true);
    call()?.resolve(text, language);
};

Deno.test("a French transcript gets the confirmation question in French", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent, spoken } = setUp({ transcribe, brain: asking, speaks: true });

    await hear(runner, () => calls[0], "Déverrouille la porte.", "fr");
    await until(() => sent.some((m) => m.type === "confirmation_request"));

    const request = sent.find((m) => m.type === "confirmation_request");

    assertEquals(
        request?.type === "confirmation_request" && request.question,
        "Déverrouiller\u00a0?",
    );
    await until(() => spoken.length === 1);
    assertEquals(spoken, ["\nDéverrouiller\u00a0?"]);
});

Deno.test("a French transcript gets the brain failure in French", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent, spoken } = setUp({
        transcribe,
        brain: () => ({
            // deno-lint-ignore require-yield
            stream: async function* () {
                throw new Error("secret");
            },
        }),
        speaks: true,
    });

    await hear(runner, () => calls[0], "Quelle heure est-il ?", "fr");
    await until(() => finalState(sent, "t1") === "failed");

    const error = sent.find((m) => m.type === "error");

    assertEquals(
        error?.type === "error" && error.message,
        "Je n'ai pas pu répondre. Veuillez réessayer.",
    );
    assertEquals(spoken, ["\nJe n'ai pas pu répondre. Veuillez réessayer."]);
});

Deno.test("a failed transcription is reported in the default language", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent, spoken } = setUp({
        transcribe,
        speaks: true,
        defaultLanguage: "fr",
    });

    runner.wake();
    await until(() => calls.length === 1);
    calls[0].reject(new Error("boom"));
    await until(() => spoken.length === 1);

    const error = sent.find((m) => m.type === "error");
    const french = "Je ne vous entends pas pour le moment. Veuillez réessayer.";

    assertEquals(spoken, [french]);
    assertEquals(error?.type === "error" && error.message, french);
});

Deno.test("a failed confirmation answer is reported in the turn's language", async () => {
    const { calls, transcribe } = fakeTranscribe();
    const { runner, sent, spoken } = setUp({
        transcribe,
        brain: asking,
        speaks: true,
        ids: ["t1", "c1", "t2", "t3"],
    });

    await hear(runner, () => calls[0], "Déverrouille la porte.", "fr");
    await until(() => sent.some((m) => m.type === "confirmation_request"));
    runner.wake();
    await until(() => calls.length === 2);
    calls[1].reject(new Error("boom"));
    await until(() => spoken.length === 2);

    assertEquals(spoken[1], "Je ne vous entends pas pour le moment. Veuillez réessayer.");
});
