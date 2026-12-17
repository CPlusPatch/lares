import { assert, assertEquals } from "@std/assert";
import type { AudioChunk } from "./audio.ts";
import { turnVoice } from "./voice.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const chunk = (text: string, overrides: Partial<AudioChunk> = {}): AudioChunk => ({
    audio: encoder.encode(text),
    rate: 22_050,
    width: 2,
    channels: 1,
    ...overrides,
});

const until = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 1000 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert(condition(), "timed out waiting");
};

type Synthesize = Parameters<typeof turnVoice>[0]["synthesize"];

/** A synthesizer whose audio fails to arrive. */
const failing = (message: string): Synthesize => () => ({
    [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error(message)) }),
});

/** Reads a stream's whole text, waits for its gate if it has one, then yields it as one chunk. */
const speaking = (gates: Promise<void>[] = []) => {
    const state = { calls: 0 };
    const synthesize: Synthesize = async function* (text) {
        const gate = gates[state.calls++];
        let full = "";

        for await (const piece of text) full += piece;
        await gate;

        yield chunk(full);
    };

    return { state, synthesize };
};

const setUp = (synthesize: Synthesize) => {
    const controller = new AbortController();
    const events: string[] = [];
    const voice = turnVoice({
        turn_id: "t1",
        signal: controller.signal,
        defaultLanguage: "en",
        synthesize,
        send: (message) =>
            events.push(
                message.type === "audio_start"
                    ? `start ${message.rate}`
                    : message.type === "error"
                    ? `error ${message.code} ${message.turn_id}`
                    : message.type,
            ),
        sendAudio: (audio) => events.push(`frame ${decoder.decode(audio)}`),
    });

    return { voice, events, controller };
};

Deno.test("text becomes audio_start, one frame per chunk, then audio_stop", async () => {
    const { voice, events } = setUp(async function* (text) {
        for await (const piece of text) yield chunk(piece);
    });

    voice.say("Hello ");
    voice.say("there.");
    await voice.finish();

    assertEquals(events, ["start 22050", "frame Hello ", "frame there.", "audio_stop"]);
});

Deno.test("a stream opens on the first text that isn't only whitespace", async () => {
    const { state, synthesize } = speaking();
    const { voice, events } = setUp(synthesize);

    voice.say(" \n");
    voice.say("");
    await voice.finish();

    assertEquals(state.calls, 0);
    assertEquals(events, []);

    const second = speaking();
    const other = setUp(second.synthesize);

    other.voice.say("\n");
    other.voice.say("Hi");
    other.voice.say(" \n");
    await other.voice.finish();

    assertEquals(second.state.calls, 1);
    assertEquals(other.events, ["start 22050", "frame Hi \n", "audio_stop"]);
});

Deno.test("a stream that makes no audio sends nothing", async () => {
    const { voice, events } = setUp(async function* (text) {
        for await (const _ of text);

        yield chunk("");
    });

    voice.say("Hello");
    await voice.finish();

    assertEquals(events, []);
});

Deno.test("a stream starts only after the previous one has finished", async () => {
    const release = Promise.withResolvers<void>();
    const { state, synthesize } = speaking([release.promise]);
    const { voice, events } = setUp(synthesize);

    voice.say("one");
    voice.endStream();
    voice.say("two");
    voice.endStream();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assertEquals(state.calls, 1);
    assertEquals(events, []);

    release.resolve();
    await voice.finish();

    assertEquals(state.calls, 2);
    assertEquals(events, [
        "start 22050",
        "frame one",
        "audio_stop",
        "start 22050",
        "frame two",
        "audio_stop",
    ]);
});

Deno.test("finish with nothing said resolves", async () => {
    const { state, synthesize } = speaking();
    const { voice } = setUp(synthesize);

    await voice.finish();

    assertEquals(state.calls, 0);
});

Deno.test("a failure before any audio sends one speech_unavailable error and no audio_stop", async () => {
    let calls = 0;
    const failure = failing("service error");
    const { voice, events } = setUp((text, signal) => {
        calls++;

        return failure(text, signal);
    });

    voice.say("Hello");
    voice.endStream();
    voice.say("again");
    await voice.finish();
    voice.say("more");

    assertEquals(events, ["error speech_unavailable t1"]);
    assertEquals(calls, 1);
});

Deno.test("the error message is a plain sentence, not the raw error", async () => {
    const messages: string[] = [];
    const voice = turnVoice({
        turn_id: "t1",
        signal: new AbortController().signal,
        defaultLanguage: "en",
        synthesize: failing("connection refused: secret"),
        send: (message) => {
            if (message.type === "error") messages.push(message.message);
        },
        sendAudio: () => {},
    });

    voice.say("Hello");
    await voice.finish();

    assertEquals(messages.length, 1);
    assert(!messages[0].includes("secret"));
});

Deno.test("a failure after audio started sends audio_stop, then the error", async () => {
    const { voice, events } = setUp(async function* () {
        await Promise.resolve();
        yield chunk("a");

        throw new Error("service error");
    });

    voice.say("Hello");
    await voice.finish();

    assertEquals(events, ["start 22050", "frame a", "audio_stop", "error speech_unavailable t1"]);
});

for (
    const [name, bad] of [
        ["a width other than the protocol's", { width: 1 }],
        ["a channel count other than the protocol's", { channels: 2 }],
    ] as const
) {
    Deno.test(`audio with ${name} is a failure`, async () => {
        const { voice, events } = setUp(async function* () {
            await Promise.resolve();
            yield chunk("a", bad);
        });

        voice.say("Hello");
        await voice.finish();

        assertEquals(events, ["error speech_unavailable t1"]);
    });
}

Deno.test("a rate that changes within a stream is a failure", async () => {
    const { voice, events } = setUp(async function* () {
        await Promise.resolve();
        yield chunk("a");
        yield chunk("b", { rate: 16_000 });
        yield chunk("c");
    });

    voice.say("Hello");
    await voice.finish();

    assertEquals(events, ["start 22050", "frame a", "audio_stop", "error speech_unavailable t1"]);
});

Deno.test("a rate may differ between streams", async () => {
    let rate = 22_050;
    const { voice, events } = setUp(async function* (text) {
        for await (const _ of text);

        yield chunk("a", { rate });
        rate = 16_000;
    });

    voice.say("one");
    voice.endStream();
    voice.say("two");
    await voice.finish();

    assertEquals(events, [
        "start 22050",
        "frame a",
        "audio_stop",
        "start 16000",
        "frame a",
        "audio_stop",
    ]);
});

Deno.test("after an abort nothing more is sent, not even audio_stop, and finish settles", async () => {
    const release = Promise.withResolvers<void>();
    const { voice, events, controller } = setUp(async function* () {
        yield chunk("a");
        await release.promise;

        yield chunk("b");
    });

    voice.say("Hello");
    await until(() => events.includes("frame a"));
    controller.abort(new Error("cancelled"));
    voice.say("more");

    // The synthesizer ignores the abort, so finish must not wait for it.
    await voice.finish();
    release.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assertEquals(events, ["start 22050", "frame a"]);
});

Deno.test("a stream queued behind another is never started after an abort", async () => {
    const release = Promise.withResolvers<void>();
    const { state, synthesize } = speaking([release.promise]);
    const { voice, events, controller } = setUp(synthesize);

    voice.say("one");
    voice.endStream();
    voice.say("two");
    await until(() => state.calls === 1);
    controller.abort(new Error("cancelled"));
    release.resolve();
    await voice.finish();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assertEquals(state.calls, 1);
    assertEquals(events, []);
});

Deno.test("say after synthesize stopped reading its text doesn't throw", async () => {
    const { voice, events } = setUp(async function* (text) {
        for await (const piece of text) {
            yield chunk(piece);

            return;
        }
    });

    voice.say("a");
    await until(() => events.includes("audio_stop"));

    voice.say("b");
    voice.endStream();
    await voice.finish();

    assertEquals(events, ["start 22050", "frame a", "audio_stop"]);
});

Deno.test("a stream is synthesized in the language set before it opened", async () => {
    const languages: (string | undefined)[] = [];
    const { voice } = setUp(async function* (text, _signal, language) {
        languages.push(language);

        for await (const piece of text) yield chunk(piece);
    });

    voice.say("Hello");
    voice.endStream();
    voice.speakIn("fr");
    voice.say("Bonjour");
    await voice.finish();

    assertEquals(languages, [undefined, "fr"]);
});

Deno.test("a language set after a stream opened doesn't change that stream", async () => {
    const languages: (string | undefined)[] = [];
    const { voice } = setUp(async function* (text, _signal, language) {
        languages.push(language);

        for await (const piece of text) yield chunk(piece);
    });

    voice.speakIn("fr");
    voice.say("Bonjour");
    voice.speakIn("en");
    await voice.finish();

    assertEquals(languages, ["fr"]);
});

Deno.test("the speech error comes in the voice's language, else the default, else English", async () => {
    const messageFor = async (defaultLanguage: string, language?: string): Promise<string> => {
        const messages: string[] = [];
        const voice = turnVoice({
            turn_id: "t1",
            signal: new AbortController().signal,
            defaultLanguage,
            synthesize: failing("down"),
            send: (message) => {
                if (message.type === "error") messages.push(message.message);
            },
            sendAudio: () => {},
        });

        if (language) voice.speakIn(language);
        voice.say("Hello");
        await voice.finish();

        return messages[0];
    };
    const french = "La voix est indisponible pour le moment, la réponse sera donc écrite.";
    const english = "Speech is unavailable right now, so the reply is text only.";

    assertEquals(await messageFor("fr"), french);
    assertEquals(await messageFor("en", "fr"), french);
    assertEquals(await messageFor("fr", "en"), english);
    assertEquals(await messageFor("de"), english);
});
