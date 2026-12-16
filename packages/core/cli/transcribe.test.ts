import { assertEquals, assertRejects } from "@std/assert";
import { SpeechError } from "../speech/errors.ts";
import { withService } from "../speech/test_service.ts";
import { encodeWav } from "../speech/wav.ts";
import { fakeProcess, serving, sttInfo } from "./test_speech.ts";
import { pcmFrames, transcribeFile } from "./transcribe.ts";

const mono = { rate: 16000, width: 2, channels: 1 };

const wavOf = (bytes: number): Uint8Array => encodeWav(mono, [new Uint8Array(bytes).fill(7)]);

const lengths = async (pcm: Uint8Array, format = mono): Promise<number[]> =>
    (await Array.fromAsync(pcmFrames(pcm, format))).map((frame) => frame.length);

Deno.test("PCM is split into frames of 100 ms with a shorter last one", async () => {
    assertEquals(await lengths(new Uint8Array(7000)), [3200, 3200, 600]);
    assertEquals(await lengths(new Uint8Array(3200)), [3200]);
    assertEquals(await lengths(new Uint8Array(0)), []);
});

Deno.test("a frame holds whole samples of every channel", async () => {
    const stereo = { rate: 44100, width: 2, channels: 2 };

    assertEquals(await lengths(new Uint8Array(40000), stereo), [17640, 17640, 4720]);
});

Deno.test("transcribeFile sends the file's audio in frames and returns the transcript", async () => {
    const handler = serving(sttInfo, async (session) => {
        await session.until("audio-stop");
        await session.send({ type: "transcript", data: { text: "turn on the light" } });
        await session.drain();
    });

    await withService(handler, async (service) => {
        const text = await transcribeFile({
            path: "/in.wav",
            config: { stt: { uri: service.uri } },
            readFile: () => Promise.resolve(wavOf(7000)),
        });

        await service.settled();

        const [, work] = service.sessions;
        const chunks = work.received.filter((event) => event.type === "audio-chunk");

        assertEquals(text, "turn on the light");
        assertEquals(chunks.map((event) => event.payload?.length), [3200, 3200, 600]);
        assertEquals(work.received.at(-1)?.type, "audio-stop");
        assertEquals(work.received[1].data, mono);
    });
});

Deno.test("a missing config section says what to add, and a missing file names the path", async () => {
    await assertRejects(
        () => transcribeFile({ path: "/in.wav", config: {} }),
        Error,
        '[speech.stt]\ncommand = ["uv", "run", "lares-speech", "stt"]',
    );

    await withService(serving(sttInfo, () => Promise.resolve()), async (service) => {
        await assertRejects(
            () =>
                transcribeFile({
                    path: "/in.wav",
                    config: { stt: { uri: service.uri } },
                    readFile: () => Promise.reject(new Deno.errors.NotFound("no such file")),
                }),
            Error,
            "Can't read /in.wav: no such file",
        );
        assertEquals(service.sessions.length, 0);
    });
});

Deno.test("a file that isn't a valid WAV fails before the service starts", async () => {
    await withService(serving(sttInfo, () => Promise.resolve()), async (service) => {
        await assertRejects(
            () =>
                transcribeFile({
                    path: "/in.wav",
                    config: { stt: { uri: service.uri } },
                    readFile: () => Promise.resolve(new TextEncoder().encode("not audio")),
                }),
            Error,
            "/in.wav: Invalid WAV",
        );
        assertEquals(service.sessions.length, 0);
    });
});

Deno.test("an error from the service is thrown, and the service is stopped", async () => {
    const handler = serving(sttInfo, async (session) => {
        await session.send({ type: "error", data: { text: "model failed" } });
        await session.drain();
    });

    await withService(handler, async (service) => {
        const child = fakeProcess(service.uri);

        await assertRejects(
            () =>
                transcribeFile({
                    path: "/in.wav",
                    config: { stt: { command: ["stt"] } },
                    readFile: () => Promise.resolve(wavOf(100)),
                    speech: { start: child.start },
                }),
            SpeechError,
            "model failed",
        );
        assertEquals(child.stops.length, 1);
        await service.settled();
    });
});

Deno.test("aborting while the service starts stops it and ends the transcription", async () => {
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const { port } = listener.addr as Deno.NetAddr;

    listener.close();

    const child = fakeProcess(`tcp://127.0.0.1:${port}`);
    const abort = new AbortController();
    const done = transcribeFile({
        path: "/in.wav",
        config: { stt: { command: ["stt"] } },
        signal: abort.signal,
        readFile: () => Promise.resolve(wavOf(100)),
        speech: { start: child.start, retryMs: 10 },
    });

    setTimeout(() => abort.abort(), 30);

    await assertRejects(() => done, Error, "was closed");
    assertEquals(child.stops.length, 1);
});
