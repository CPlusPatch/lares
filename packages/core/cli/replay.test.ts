import { assertEquals, assertRejects } from "@std/assert";
import { config } from "../endpoint/test_server.ts";
import { withService } from "../speech/test_service.ts";
import { encodeWav } from "../speech/wav.ts";
import { replayCorpus } from "./replay.ts";
import { serving, sttInfo } from "./test_speech.ts";

const wav = encodeWav({ rate: 16000, width: 2, channels: 1 }, [new Uint8Array(3200).fill(5)]);

const files = (text: string, maxWer = 0.1) => (path: string): Promise<Uint8Array> =>
    Promise.resolve(
        path === "/c/corpus.toml"
            ? new TextEncoder().encode(
                `max_wer = ${maxWer}\n[[cases]]\nwav = "a.wav"\ntext = ${JSON.stringify(text)}\n`,
            )
            : wav,
    );

const hears = (text: string) =>
    serving(sttInfo, async (session) => {
        await session.until("audio-stop");
        await session.send({ type: "transcript", data: { text } });
        await session.drain();
    });

Deno.test("a replay within the limits prints the report and returns", async () => {
    await withService(hears("what time is it"), async (stt) => {
        const printed: string[] = [];

        await replayCorpus({
            config: { ...config, speech: { stt: { uri: stt.uri } } },
            dir: "/c",
            live: false,
            readFile: files("what time is it"),
            print: (text) => printed.push(text),
        });

        assertEquals(printed.length, 1);
        assertEquals(printed[0].startsWith("ok    a.wav"), true);
    });
});

Deno.test("a replay that misses the limits prints the report and throws", async () => {
    await withService(hears("what is it"), async (stt) => {
        const printed: string[] = [];

        await assertRejects(
            () =>
                replayCorpus({
                    config: { ...config, speech: { stt: { uri: stt.uri } } },
                    dir: "/c",
                    live: false,
                    readFile: files("what time is it"),
                    print: (text) => printed.push(text),
                }),
            Error,
            "The replay failed.",
        );
        assertEquals(printed[0].includes("WER 25.0% (max 10.0%)"), true);
    });
});

Deno.test("a bad corpus fails before any service starts", async () => {
    await withService(hears(""), async (stt) => {
        await assertRejects(
            () =>
                replayCorpus({
                    config: { ...config, speech: { stt: { uri: stt.uri } } },
                    dir: "/c",
                    live: false,
                    readFile: () => Promise.reject(new Deno.errors.NotFound("no such file")),
                }),
            Error,
            "/c/corpus.toml",
        );
        assertEquals(stt.sessions.length, 0);
    });
});

Deno.test("a config without speech-to-text says what to add", async () => {
    await assertRejects(
        () => replayCorpus({ config, dir: "/c", live: false, readFile: files("") }),
        Error,
        "[speech.stt]",
    );
});

Deno.test("an aborted replay stops before the next case", async () => {
    await withService(hears("what time is it"), async (stt) => {
        const abort = new AbortController();

        abort.abort(new Error("stopped"));

        await assertRejects(
            () =>
                replayCorpus({
                    config: { ...config, speech: { stt: { uri: stt.uri } } },
                    dir: "/c",
                    live: false,
                    signal: abort.signal,
                    readFile: files("what time is it"),
                    print: () => {},
                }),
            Error,
        );
    });
});
