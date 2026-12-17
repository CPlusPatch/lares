import { assert, assertEquals, assertRejects } from "@std/assert";
import { SpeechError } from "./errors.ts";
import { transcribe } from "./stt.ts";
import { withService } from "./test_service.ts";

const format = { rate: 16000, width: 2, channels: 1 };

const frames = async function* (...chunks: number[][]): AsyncGenerator<Uint8Array> {
    for (const chunk of chunks) yield new Uint8Array(chunk);
};

/** A source that never produces anything, and notes when it is closed. */
const stuckSource = (): { source: AsyncIterable<Uint8Array>; returned: Promise<void> } => {
    const { promise, resolve } = Promise.withResolvers<void>();

    return {
        returned: promise,
        source: {
            [Symbol.asyncIterator]: () => ({
                next: () => new Promise(() => {}),
                return: () => {
                    resolve();

                    return Promise.resolve({ done: true, value: undefined });
                },
            }),
        },
    };
};

Deno.test("transcribe sends the audio and returns the transcript's text", async () => {
    await withService(async (session) => {
        await session.until("audio-stop");
        await session.send({ type: "transcript", data: { text: "turn on the lights", extra: 1 } });
        await session.drain();
    }, async (service) => {
        const heard = await transcribe({
            uri: service.uri,
            audio: frames([1, 2], [3, 4, 5, 6]),
            format,
        });

        assertEquals(heard, {
            text: "turn on the lights",
            language: undefined,
            confidence: undefined,
        });
        await service.settled();
        assertEquals(service.sessions[0].received, [
            { type: "transcribe", data: {} },
            { type: "audio-start", data: format },
            { type: "audio-chunk", data: format, payload: new Uint8Array([1, 2]) },
            { type: "audio-chunk", data: format, payload: new Uint8Array([3, 4, 5, 6]) },
            { type: "audio-stop", data: {} },
        ]);
    });
});

Deno.test("transcribe sends only the format's fields", async () => {
    await withService(async (session) => {
        await session.until("audio-stop");
        await session.send({ type: "transcript", data: { text: "" } });
        await session.drain();
    }, async (service) => {
        const heard = await transcribe({
            uri: service.uri,
            audio: frames(),
            format: { ...format, extra: true } as typeof format,
        });

        assertEquals(heard, { text: "", language: undefined, confidence: undefined });
        await service.settled();
        assertEquals(service.sessions[0].received[1], { type: "audio-start", data: format });
    });
});

Deno.test("an error event rejects with a SpeechError carrying its code", async () => {
    await withService(async (session) => {
        await session.until("audio-stop");
        await session.send({
            type: "error",
            data: { text: "Transcription failed", code: "stt-failed" },
        });
        await session.drain();
    }, async (service) => {
        const error = await assertRejects(
            () => transcribe({ uri: service.uri, audio: frames([1, 2]), format }),
            SpeechError,
            "Transcription failed",
        );

        assertEquals(error.code, "stt-failed");
        await service.settled();
    });
});

Deno.test("a service that closes before the transcript rejects", async () => {
    await withService(async (session) => {
        await session.until("audio-stop");
        session.close();
    }, async (service) => {
        await assertRejects(
            () => transcribe({ uri: service.uri, audio: frames([1, 2]), format }),
            Error,
            "closed the connection before it sent a transcript",
        );
    });
});

Deno.test("a transcript with no text rejects", async () => {
    await withService(async (session) => {
        await session.until("audio-stop");
        await session.send({ type: "transcript", data: { text: 5 } });
        await session.drain();
    }, async (service) => {
        await assertRejects(
            () => transcribe({ uri: service.uri, audio: frames([1, 2]), format }),
            Error,
            "Invalid transcript",
        );
        await service.settled();
    });
});

Deno.test("aborting mid-way rejects with the reason and closes the connection", async () => {
    const controller = new AbortController();
    const reached = Promise.withResolvers<void>();
    const stuck = stuckSource();

    await withService(async (session) => {
        await session.until("audio-start");
        reached.resolve();
        await session.drain();
    }, async (service) => {
        const result = transcribe({
            uri: service.uri,
            audio: stuck.source,
            format,
            signal: controller.signal,
        });

        await reached.promise;
        controller.abort(new Error("cancelled"));

        await assertRejects(() => result, Error, "cancelled");
        await stuck.returned;
        await service.settled();
    });
});

Deno.test("an audio source that throws rejects with its error and closes the connection", async () => {
    await withService(async (session) => {
        await session.drain();
    }, async (service) => {
        const audio = async function* (): AsyncGenerator<Uint8Array> {
            yield new Uint8Array([1, 2]);

            throw new Error("the microphone failed");
        };

        await assertRejects(
            () => transcribe({ uri: service.uri, audio: audio(), format }),
            Error,
            "the microphone failed",
        );
        await service.settled();
        assertEquals(service.sessions[0].received.map((event) => event.type), [
            "transcribe",
            "audio-start",
            "audio-chunk",
        ]);
    });
});

Deno.test("an error that arrives while the source is blocked ends the call and the source", async () => {
    const stuck = stuckSource();

    await withService(async (session) => {
        await session.until("audio-start");
        await session.send({
            type: "error",
            data: { text: "Audio is longer than 60 s", code: "audio-too-long" },
        });
        await session.drain();
    }, async (service) => {
        await assertRejects(
            () => transcribe({ uri: service.uri, audio: stuck.source, format }),
            SpeechError,
            "longer than 60 s",
        );
        await stuck.returned;
        await service.settled();
    });
});

Deno.test("a transcript that arrives early stops the source", async () => {
    const closed = Promise.withResolvers<void>();
    let produced = 0;
    const endless = async function* (): AsyncGenerator<Uint8Array> {
        try {
            while (true) {
                produced++;
                yield new Uint8Array([1, 2]);
                await new Promise((resolve) => setTimeout(resolve, 0));
            }
        } finally {
            closed.resolve();
        }
    };

    await withService(async (session) => {
        await session.until("audio-chunk");
        await session.send({ type: "transcript", data: { text: "enough" } });
        await session.drain();
    }, async (service) => {
        assertEquals(await transcribe({ uri: service.uri, audio: endless(), format }), {
            text: "enough",
            language: undefined,
            confidence: undefined,
        });
        await closed.promise;
        await service.settled();
        assert(produced >= 1);
        assert(service.sessions[0].received.every((event) => event.type !== "audio-stop"));
    });
});

Deno.test("a service that can't be reached rejects", async () => {
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const uri = `tcp://127.0.0.1:${(listener.addr as Deno.NetAddr).port}`;

    listener.close();

    await assertRejects(() => transcribe({ uri, audio: frames(), format }), Error, uri);
});

Deno.test("transcribe returns the transcript's language, and none when it is null", async () => {
    for (
        const [data, language] of [[{ text: "bonjour", language: "fr" }, "fr"], [{
            text: "hi",
            language: null,
        }, undefined]] as const
    ) {
        await withService(async (session) => {
            await session.until("audio-stop");
            await session.send({ type: "transcript", data });
            await session.drain();
        }, async (service) => {
            const heard = await transcribe({ uri: service.uri, audio: frames(), format });

            assertEquals(heard, { text: data.text, language, confidence: undefined });
        });
    }
});

Deno.test("transcribe returns the transcript's confidence, and none when it is null", async () => {
    for (const [lares_confidence, confidence] of [[0.873, 0.873], [null, undefined]] as const) {
        await withService(async (session) => {
            await session.until("audio-stop");
            await session.send({ type: "transcript", data: { text: "hi", lares_confidence } });
            await session.drain();
        }, async (service) => {
            const heard = await transcribe({ uri: service.uri, audio: frames(), format });

            assertEquals(heard.confidence, confidence);
        });
    }
});

Deno.test("a transcript with a confidence outside [0, 1] rejects", async () => {
    await withService(async (session) => {
        await session.until("audio-stop");
        await session.send({ type: "transcript", data: { text: "hi", lares_confidence: 1.5 } });
        await session.drain();
    }, async (service) => {
        await assertRejects(
            () => transcribe({ uri: service.uri, audio: frames(), format }),
            Error,
            "Invalid transcript",
        );
    });
});
