import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { AudioChunk } from "../speech/audio.ts";
import { withService } from "../speech/test_service.ts";
import { decodeWav } from "../speech/wav.ts";
import { sayToFile, wavOfChunks } from "./say.ts";
import { fakeProcess, serving, ttsInfo } from "./test_speech.ts";

const format = { rate: 22050, width: 2, channels: 1 };
const chunk = (audio: number[], overrides: Partial<AudioChunk> = {}): AudioChunk => ({
    ...format,
    ...overrides,
    audio: new Uint8Array(audio),
});

Deno.test("chunks of one format make one WAV", () => {
    const { format: got, pcm } = decodeWav(wavOfChunks([chunk([1, 2]), chunk([3, 4, 5, 6])]));

    assertEquals(got, format);
    assertEquals([...pcm], [1, 2, 3, 4, 5, 6]);
});

Deno.test("no chunks, or only empty ones, is an error", () => {
    assertThrows(() => wavOfChunks([]), Error, "sent no audio");
    assertThrows(() => wavOfChunks([chunk([])]), Error, "sent no audio");
});

Deno.test("chunks in different formats are an error", () => {
    assertThrows(
        () => wavOfChunks([chunk([1, 2]), chunk([3, 4], { rate: 16000 })]),
        Error,
        "different formats",
    );
    assertThrows(
        () => wavOfChunks([chunk([1, 2]), chunk([3, 4], { channels: 2 })]),
        Error,
        "different formats",
    );
});

const audioChunk = (bytes: number[]) => ({
    type: "audio-chunk",
    data: format,
    payload: new Uint8Array(bytes),
});

Deno.test("sayToFile sends the text and writes the audio as a WAV", async () => {
    const handler = serving(ttsInfo, async (session) => {
        await session.until("synthesize-stop");
        await session.send(audioChunk([1, 2]), audioChunk([3, 4]), {
            type: "synthesize-stopped",
            data: {},
        });
        await session.drain();
    });

    await withService(handler, async (service) => {
        const written: [string, Uint8Array][] = [];

        await sayToFile({
            text: "Hello there",
            out: "/out.wav",
            config: { tts: { uri: service.uri } },
            languages: ["en"],
            writeFile: (path, data) => {
                written.push([path, data]);

                return Promise.resolve();
            },
        });
        await service.settled();

        const texts = service.sessions[1].received
            .filter((event) => event.type === "synthesize-chunk")
            .map((event) => event.data.text);

        assertEquals(texts, ["Hello there"]);
        assertEquals(written.length, 1);
        assertEquals(written[0][0], "/out.wav");
        assertEquals([...decodeWav(written[0][1]).pcm], [1, 2, 3, 4]);
    });
});

Deno.test("sayToFile fails without a tts section, and with empty text before starting", async () => {
    await assertRejects(
        () => sayToFile({ text: "hi", out: "/out.wav", config: {}, languages: ["en"] }),
        Error,
        '[speech.tts]\ncommand = ["uv", "run", "lares-speech", "tts"]',
    );

    await withService(serving(ttsInfo, () => Promise.resolve()), async (service) => {
        await assertRejects(
            () =>
                sayToFile({
                    text: "  ",
                    out: "/out.wav",
                    config: { tts: { uri: service.uri } },
                    languages: ["en"],
                }),
            Error,
            "no text to say",
        );
        assertEquals(service.sessions.length, 0);
    });
});

Deno.test("sayToFile fails when no audio comes back, and stops the service", async () => {
    const handler = serving(ttsInfo, async (session) => {
        await session.until("synthesize-stop");
        await session.send({ type: "synthesize-stopped", data: {} });
        await session.drain();
    });

    await withService(handler, async (service) => {
        const child = fakeProcess(service.uri);
        const written: string[] = [];

        await assertRejects(
            () =>
                sayToFile({
                    text: "Hello",
                    out: "/out.wav",
                    config: { tts: { command: ["tts"] } },
                    languages: ["en"],
                    writeFile: (path) => Promise.resolve(void written.push(path)),
                    speech: { start: child.start },
                }),
            Error,
            "sent no audio",
        );
        assertEquals(written, []);
        assertEquals(child.stops.length, 1);
        await service.settled();
    });
});

Deno.test("sayToFile names the file it can't write", async () => {
    const handler = serving(ttsInfo, async (session) => {
        await session.until("synthesize-stop");
        await session.send(audioChunk([1, 2]), { type: "synthesize-stopped", data: {} });
        await session.drain();
    });

    await withService(handler, async (service) => {
        await assertRejects(
            () =>
                sayToFile({
                    text: "Hello",
                    out: "/nope/out.wav",
                    config: { tts: { uri: service.uri } },
                    languages: ["en"],
                    writeFile: () => Promise.reject(new Deno.errors.NotFound("no such directory")),
                }),
            Error,
            "Can't write /nope/out.wav: no such directory",
        );
        await service.settled();
    });
});
