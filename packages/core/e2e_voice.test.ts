import { upstreamAudio } from "@lares/protocol";
import type { CoreMessage } from "@lares/protocol";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { fakeBrain } from "./brain/fake.ts";
import {
    type Client,
    connectedClient,
    plain,
    rememberBrain,
    until,
    withE2eServer,
} from "./endpoint/test_server.ts";
import { type Service, type Session, withService } from "./speech/test_service.ts";

const isDone = (messages: CoreMessage[]): boolean =>
    messages.some((m) => m.type === "turn_state" && m.state === "done");

const states = (client: Client): string[] =>
    client.messages.flatMap((m) => m.type === "turn_state" ? [m.state] : []);

const reply = (client: Client): string =>
    client.messages.flatMap((m) => m.type === "reply_delta" ? [m.text] : []).join("");

/** What a client received, in order, with each binary frame as "frame". */
const order = (client: Client): string[] =>
    client.received.map((m) =>
        m instanceof Uint8Array ? "frame" : m.type === "turn_state" ? `state:${m.state}` : m.type
    );

/** Answers once the audio ends. */
const hears = (text: string, language?: string) => async (session: Session): Promise<void> => {
    await session.until("audio-stop");
    await session.send({ type: "transcript", data: { text, language } });
    await session.drain();
};

/** Waits for the client to leave without answering. */
const deaf = async (session: Session): Promise<void> => {
    await session.drain();
};

const speakFormat = { rate: 22_050, width: 2, channels: 1 };

/** Answers each synthesis with two audio chunks. */
const speaks = async (session: Session): Promise<void> => {
    if ((await session.next())?.type === "lares-preload") return session.drain();

    await session.until("synthesize-stop");
    await session.send(
        { type: "audio-start", data: speakFormat },
        { type: "audio-chunk", data: speakFormat, payload: new Uint8Array([1, 2]) },
        { type: "audio-chunk", data: speakFormat, payload: new Uint8Array([3, 4]) },
        { type: "audio-stop", data: {} },
        { type: "synthesize-stopped", data: {} },
    );
    await session.drain();
};

const ready = (service: Service): { uri: string; ready: Promise<void> } => ({
    uri: service.uri,
    ready: Promise.resolve(),
});

const pcm = (...chunks: number[][]): Uint8Array<ArrayBuffer>[] =>
    chunks.map((chunk) => new Uint8Array(chunk));

Deno.test("a spoken turn goes listening, thinking, transcript, the reply as text and audio, done", async () => {
    await withService(hears("hello there"), async (stt) => {
        await withService(speaks, async (tts) => {
            const options = { ...plain, stt: ready(stt), tts: ready(tts) };

            await withE2eServer(options, async (connect) => {
                const client = await connectedClient(connect, { mic: true, speaker: true });
                const frames = pcm([1, 2, 3, 4], [5, 6], [7, 8, 9, 10]);

                client.send({ type: "wake", pre_roll_ms: 200, wake_word: "hey_jarvis" });
                for (const frame of frames) client.sendRaw(frame);
                client.send({ type: "utterance_end" });
                await client.waitFor(isDone);

                assertEquals(order(client), [
                    "welcome",
                    "state:listening",
                    "state:thinking",
                    "transcript",
                    "state:replying",
                    "reply_delta",
                    "reply_delta",
                    "audio_start",
                    "frame",
                    "frame",
                    "audio_stop",
                    "state:done",
                ]);
                assertEquals(
                    client.messages.find((m) => m.type === "transcript")?.text,
                    "hello there",
                );
                assertEquals(reply(client), "Hello there.");

                const received = stt.sessions[0].received;
                const format = upstreamAudio;

                assertEquals(received[0], { type: "transcribe", data: {} });
                assertEquals(received[1], { type: "audio-start", data: format });
                assertEquals(
                    received.filter((e) => e.type === "audio-chunk").map((e) => e.payload),
                    frames,
                );
                assertEquals(received.at(-1), { type: "audio-stop", data: {} });
            });
        });
    });
});

Deno.test("a French transcript has the text-to-speech service told the language", async () => {
    await withService(hears("Quelle heure est-il ?", "fr"), async (stt) => {
        await withService(speaks, async (tts) => {
            const options = { ...plain, stt: ready(stt), tts: ready(tts) };

            await withE2eServer(options, async (connect) => {
                const client = await connectedClient(connect, { mic: true, speaker: true });

                client.send({ type: "wake", pre_roll_ms: 0 });
                client.sendRaw(new Uint8Array([1, 2]));
                client.send({ type: "utterance_end" });
                await client.waitFor(isDone);
                await tts.settled();

                const sent = tts.sessions.find((s) =>
                    s.received[0]?.type !== "lares-preload"
                )?.received ?? [];

                assertEquals(sent[0], {
                    type: "synthesize-start",
                    data: { voice: { language: "fr" } },
                });
                assertEquals(sent.find((e) => e.type === "synthesize")?.data.voice, {
                    language: "fr",
                });
            });
        });
    });
});

Deno.test("without a speech-to-text service the turn gets speech_unavailable, then failed", async () => {
    await withE2eServer(plain, async (connect) => {
        const client = await connectedClient(connect, { mic: true });

        client.send({ type: "wake", pre_roll_ms: 0 });
        client.sendRaw(new Uint8Array([1, 2]));
        client.send({ type: "utterance_end" });
        await client.waitFor((messages) =>
            messages.some((m) => m.type === "turn_state" && m.state === "failed")
        );

        assertEquals(order(client), [
            "welcome",
            "state:listening",
            "state:thinking",
            "error",
            "state:failed",
        ]);
        assertEquals(
            client.messages.flatMap((m) => m.type === "error" ? [m.code] : []),
            ["speech_unavailable"],
        );
    });
});

Deno.test("a speech-to-text service that isn't ready gives speech_unavailable", async () => {
    const stt = { uri: "tcp://127.0.0.1:1", ready: new Promise<void>(() => {}) };

    await withE2eServer({ ...plain, stt }, async (connect) => {
        const client = await connectedClient(connect, { mic: true });

        client.send({ type: "wake", pre_roll_ms: 0 });
        await client.waitFor((messages) =>
            messages.some((m) => m.type === "turn_state" && m.state === "failed")
        );

        assertEquals(
            client.messages.flatMap((m) => m.type === "error" ? [m.code] : []),
            ["speech_unavailable"],
        );
    });
});

Deno.test("a spoken yes to a confirmation saves the note", async () => {
    await withService(hears("yes"), async (stt) => {
        await withE2eServer({ brain: rememberBrain, stt: ready(stt) }, async (connect, core) => {
            const client = await connectedClient(connect, { mic: true });

            client.send({ type: "text", text: "remember milk" });
            await client.waitFor((messages) =>
                messages.some((m) => m.type === "confirmation_request")
            );
            client.send({ type: "wake", pre_roll_ms: 0 });
            client.sendRaw(new Uint8Array([1, 2]));
            client.send({ type: "utterance_end" });
            await client.waitFor(isDone);

            const rows = core.audit.recent(10);

            assertEquals(states(client), [
                "thinking",
                "confirming",
                "thinking",
                "replying",
                "done",
            ]);
            assertEquals(client.messages.find((m) => m.type === "transcript")?.text, "yes");
            assertStringIncludes(reply(client), "Saved note");
            assertEquals(rows.map((row) => [row.tool, row.approved]), [["remember", true]]);
        });
    });
});

Deno.test("a wake during a reply cancels it and starts listening", async () => {
    const brain = () => fakeBrain(() => ["a", "b", "c", "d"], { delayMs: 50 });

    await withService(deaf, async (stt) => {
        await withE2eServer({ brain, stt: ready(stt) }, async (connect) => {
            const client = await connectedClient(connect, { mic: true });

            client.send({ type: "text", text: "one" });
            await client.waitFor((messages) => messages.some((m) => m.type === "reply_delta"));
            client.send({ type: "wake", pre_roll_ms: 0 });
            await client.waitFor((messages) =>
                messages.some((m) => m.type === "turn_state" && m.state === "listening")
            );

            const first = client.messages.find((m) => m.type === "turn_state");
            const listening = client.messages.findLast((m) => m.type === "turn_state");

            assertEquals(states(client), ["thinking", "replying", "cancelled", "listening"]);
            assert(first?.type === "turn_state" && listening?.type === "turn_state");
            assert(listening.turn_id !== first.turn_id);

            await until(() => stt.sessions.length === 1);
        });
    });
});

/** The types of the events a text-to-speech service received. */
const preloads = (service: Service): string[] =>
    service.sessions.flatMap((session) => session.received.map((event) => event.type))
        .filter((type) => type === "lares-preload");

Deno.test("a wake has a speaking session ask the text-to-speech service to preload", async () => {
    await withService((session) => session.drain(), async (tts) => {
        await withE2eServer({ ...plain, tts: ready(tts) }, async (connect) => {
            const client = await connectedClient(connect, { mic: true, speaker: true });

            client.send({ type: "wake", pre_roll_ms: 0 });
            await until(() => preloads(tts).length > 0);

            assertEquals(preloads(tts), ["lares-preload"]);
        });
    });
});

Deno.test("a wake without a speaker sends the text-to-speech service nothing", async () => {
    await withService((session) => session.drain(), async (tts) => {
        await withE2eServer({ ...plain, tts: ready(tts) }, async (connect) => {
            const client = await connectedClient(connect, { mic: true, speaker: false });

            client.send({ type: "wake", pre_roll_ms: 0 });
            await client.waitFor((messages) =>
                messages.some((m) => m.type === "turn_state" && m.state === "listening")
            );

            assertEquals(preloads(tts), []);
        });
    });
});
