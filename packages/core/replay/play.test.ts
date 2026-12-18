import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { config } from "../endpoint/test_server.ts";
import { serving, sttInfo, ttsInfo } from "../cli/test_speech.ts";
import { type Service, type Session, withService } from "../speech/test_service.ts";
import type { CorpusCase, ExpectedTool } from "./corpus.ts";
import { playCase as play } from "./play.ts";

const audio = new Uint8Array(6400).fill(5);

const remember: ExpectedTool = {
    name: "remember",
    verdict: "confirm",
    approved: true,
    input: { text: "milk", pinned: false },
};

const caseOf = (overrides: Partial<CorpusCase> = {}): CorpusCase => ({
    name: "remember.wav",
    pcm: audio,
    text: "remember milk",
    also: [],
    tools: [remember],
    route: "brain",
    ...overrides,
});

const playCase = (
    options: Omit<Parameters<typeof play>[0], "homeAssistantPhrases"> & {
        homeAssistantPhrases?: string[];
    },
) => play({ homeAssistantPhrases: [], ...options });

const service = (fake: Service) => ({ uri: fake.uri, ready: Promise.resolve() });

/** Hears each utterance as the next of `texts`. */
const hears = (...texts: string[]) =>
    serving(sttInfo, async (session) => {
        await session.until("audio-stop");
        await session.send({ type: "transcript", data: { text: texts.shift() ?? "" } });
        await session.drain();
    });

const speaks = serving(ttsInfo, async (session: Session) => {
    const format = { rate: 22_050, width: 2, channels: 1 };

    if (session.received[0]?.type === "lares-preload") return session.drain();

    await session.until("synthesize-stop");
    await session.send(
        { type: "audio-start", data: format },
        { type: "audio-chunk", data: format, payload: new Uint8Array([1, 2]) },
        { type: "audio-stop", data: {} },
        { type: "synthesize-stopped", data: {} },
    );
    await session.drain();
});

Deno.test("a confirmed action is played with a spoken yes", async () => {
    await withService(hears("remember milk", "yes"), async (stt) => {
        const result = await playCase({
            testCase: caseOf({ answer: audio }),
            config,
            stt: service(stt),
            live: false,
        });

        assertEquals(result.problem, undefined);
        assertEquals(result.heard, "remember milk");
        assertEquals(result.errors, 0);
        assertEquals(result.actionsRight, true);
        assertEquals(typeof result.latency.transcript, "number");
        assertEquals(typeof result.latency.reply, "number");
        assertEquals(result.latency.audio, undefined);
    });
});

Deno.test("a confirmation with no answer WAV is declined", async () => {
    await withService(hears("remember milk", "remember milk"), async (stt) => {
        const declined = { ...remember, approved: false };
        const result = await playCase({
            testCase: caseOf({ tools: [declined] }),
            config,
            stt: service(stt),
            live: false,
        });

        assertEquals(result.problem, undefined);

        const wrong = await playCase({
            testCase: caseOf(),
            config,
            stt: service(stt),
            live: false,
        });

        assertStringIncludes(wrong.problem ?? "", "approved was false, expected true");
        assertEquals(wrong.actionsRight, false);
    });
});

Deno.test("heard words that differ are counted, and the wake word is stripped", async () => {
    await withService(hears("hey jarvis what time is it"), async (stt) => {
        const result = await playCase({
            testCase: caseOf({ text: "what time was it", tools: [] }),
            config,
            wakeWord: "hey_jarvis",
            stt: service(stt),
            live: false,
        });

        assertEquals(result.heard, "what time is it");
        assertEquals(result.errors, 1);
        assertEquals(result.problem, undefined);
    });
});

Deno.test("an unclear answer is declined, and doesn't replace what was heard", async () => {
    await withService(hears("remember milk", "purple"), async (stt) => {
        const result = await playCase({
            testCase: caseOf({ answer: audio, tools: [{ ...remember, approved: false }] }),
            config,
            stt: service(stt),
            live: false,
        });

        assertEquals(result.problem, undefined);
        assertEquals(result.heard, "remember milk");
    });
});

Deno.test("an abort stops the case, before or during its turn", async () => {
    const deaf = serving(sttInfo, (session) => session.drain());

    await withService(deaf, async (stt) => {
        const play = (signal: AbortSignal) =>
            playCase({ testCase: caseOf(), config, stt: service(stt), live: false, signal });
        const controller = new AbortController();

        await assertRejects(() => play(AbortSignal.abort(new Error("early"))), Error, "early");

        const playing = play(controller.signal);
        setTimeout(() => controller.abort(new Error("late")), 20);

        await assertRejects(() => playing, Error, "late");
    });
});

Deno.test("a read tool's call is checked too", async () => {
    await withService(hears("what time is it"), async (stt) => {
        const result = await playCase({
            testCase: caseOf({
                text: "what time is it",
                tools: [{ name: "time", verdict: "allow", input: {} }],
            }),
            config,
            stt: service(stt),
            live: false,
        });

        assertEquals(result.problem, undefined);
        assertEquals(result.actionsRight, true);
    });
});

Deno.test("nothing heard ends the turn without tools", async () => {
    await withService(hears(""), async (stt) => {
        const quiet = await playCase({
            testCase: caseOf({ text: "", tools: [] }),
            config,
            stt: service(stt),
            live: false,
        });

        assertEquals(quiet.problem, undefined);
        assertEquals(quiet.latency.reply, undefined);

        const missing = await playCase({
            testCase: caseOf({ text: "", tools: [remember] }),
            config,
            stt: service(stt),
            live: false,
        });

        assertStringIncludes(missing.problem ?? "", "expected 1 tool call(s)");
    });
});

Deno.test("the first audio of a spoken reply is timed", async () => {
    await withService(hears("what time is it"), async (stt) => {
        await withService(speaks, async (tts) => {
            const result = await playCase({
                testCase: caseOf({ text: "what time is it", tools: [] }),
                config,
                stt: service(stt),
                tts: service(tts),
                live: false,
            });

            assertEquals(result.problem, undefined);
            assertEquals(typeof result.latency.audio, "number");
            assertEquals(result.latency.replyAudio, result.latency.audio);
        });
    });
});

Deno.test("a speech-to-text failure fails the turn with its message", async () => {
    const failing = serving(sttInfo, async (session) => {
        await session.until("audio-stop");
        await session.send({ type: "error", data: { text: "model failed" } });
        await session.drain();
    });

    await withService(failing, async (stt) => {
        const result = await playCase({
            testCase: caseOf({ tools: [] }),
            config,
            stt: service(stt),
            live: false,
        });

        assertStringIncludes(result.problem ?? "", "the turn failed: I can't hear you");
        assertEquals(result.heard, "");
    });
});

Deno.test("a turn that never ends times out", async () => {
    const deaf = serving(sttInfo, (session) => session.drain());

    await withService(deaf, async (stt) => {
        const result = await playCase({
            testCase: caseOf({ tools: [] }),
            config,
            stt: service(stt),
            live: false,
            timeoutMs: 50,
        });

        assertEquals(result.problem, "timed out after 0.05 s");
    });
});

Deno.test("a case routed to Home Assistant is handled by its fake and calls no tools", async () => {
    await withService(hears("Turn on the fan."), async (stt) => {
        const result = await playCase({
            testCase: caseOf({ text: "turn on the fan", tools: [], route: "home_assistant" }),
            config,
            stt: service(stt),
            homeAssistantPhrases: ["turn on the fan"],
            live: false,
        });

        assertEquals(result.problem, undefined);
        assertEquals(result.actionsRight, true);
    });
});

Deno.test("a turn that never ends reports the timeout, not a route", async () => {
    const deaf = serving(sttInfo, (session) => session.drain());

    await withService(deaf, async (stt) => {
        const result = await playCase({
            testCase: caseOf({ tools: [], route: "home_assistant" }),
            config,
            stt: service(stt),
            live: false,
            timeoutMs: 50,
        });

        assertEquals(result.problem, "timed out after 0.05 s");
    });
});

Deno.test("a case expecting the brain fails when Home Assistant handles it", async () => {
    await withService(hears("turn on the fan"), async (stt) => {
        const result = await playCase({
            testCase: caseOf({ text: "turn on the fan", tools: [] }),
            config,
            stt: service(stt),
            homeAssistantPhrases: ["turn on the fan"],
            live: false,
        });

        assertEquals(result.problem, "routed to home_assistant, expected brain");
        assertEquals(result.actionsRight, false);
    });
});

Deno.test("a control word case is routed to control", async () => {
    await withService(hears("Stop."), async (stt) => {
        const result = await playCase({
            testCase: caseOf({ text: "stop", tools: [], route: "control" }),
            config,
            stt: service(stt),
            live: false,
        });

        assertEquals(result.problem, undefined);
        assertEquals(result.actionsRight, true);
    });
});
