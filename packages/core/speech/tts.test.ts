import { assertEquals, assertRejects } from "@std/assert";
import type { AudioChunk } from "./audio.ts";
import { SpeechError } from "./errors.ts";
import { preloadVoices, synthesize } from "./tts.ts";
import { withService } from "./test_service.ts";
import type { WyomingEvent } from "./wyoming.ts";

const pieces = async function* (...texts: string[]): AsyncGenerator<string> {
    for (const text of texts) yield text;
};

const format = { rate: 22050, width: 2, channels: 1 };

const audio = (bytes: number[], data: Record<string, unknown> = format): WyomingEvent => ({
    type: "audio-chunk",
    data,
    payload: new Uint8Array(bytes),
});

Deno.test("synthesize sends the text and yields each audio chunk with its own format", async () => {
    const other = { rate: 16000, width: 2, channels: 2 };

    await withService(async (session) => {
        await session.until("synthesize-stop");
        await session.send(
            { type: "audio-start", data: format },
            audio([1, 2]),
            audio([3, 4]),
            { type: "audio-stop", data: {} },
            { type: "audio-start", data: other },
            audio([5, 6], { ...other, timestamp: null }),
            { type: "audio-stop", data: {} },
            { type: "synthesize-stopped", data: {} },
        );
        await session.drain();
    }, async (service) => {
        const chunks = await Array.fromAsync(
            synthesize({ uri: service.uri, text: pieces("Hello ", "", "world.") }),
        );

        assertEquals(
            chunks,
            [
                { audio: new Uint8Array([1, 2]), ...format },
                { audio: new Uint8Array([3, 4]), ...format },
                { audio: new Uint8Array([5, 6]), ...other },
            ] satisfies AudioChunk[],
        );

        await service.settled();
        assertEquals(service.sessions[0].received, [
            { type: "synthesize-start", data: {} },
            { type: "synthesize-chunk", data: { text: "Hello " } },
            { type: "synthesize-chunk", data: { text: "world." } },
            { type: "synthesize", data: { text: "Hello world." } },
            { type: "synthesize-stop", data: {} },
        ]);
    });
});

Deno.test("synthesize yields audio while the text is still being written", async () => {
    const heard = Promise.withResolvers<void>();
    const text = async function* (): AsyncGenerator<string> {
        yield "First.";

        await heard.promise;

        yield "Second.";
    };

    await withService(async (session) => {
        await session.until("synthesize-chunk");
        await session.send(audio([1, 2]));
        await session.until("synthesize-stop");
        await session.send(audio([3, 4]), { type: "synthesize-stopped", data: {} });
        await session.drain();
    }, async (service) => {
        const received: number[][] = [];

        for await (const chunk of synthesize({ uri: service.uri, text: text() })) {
            received.push([...chunk.audio]);
            heard.resolve();
        }

        assertEquals(received, [[1, 2], [3, 4]]);
        await service.settled();
    });
});

Deno.test("a chunk with no payload yields empty audio", async () => {
    await withService(async (session) => {
        await session.until("synthesize-stop");
        await session.send({ type: "audio-chunk", data: format }, {
            type: "synthesize-stopped",
            data: {},
        });
        await session.drain();
    }, async (service) => {
        const chunks = await Array.fromAsync(synthesize({ uri: service.uri, text: pieces("Hi.") }));

        assertEquals(chunks, [{ audio: new Uint8Array(), ...format }]);
        await service.settled();
    });
});

Deno.test("stopping early closes the connection", async () => {
    await withService(async (session) => {
        await session.until("synthesize-start");
        await session.send(audio([1, 2]), audio([3, 4]));
        await session.drain();
    }, async (service) => {
        const text = async function* (): AsyncGenerator<string> {
            yield "Long";

            await new Promise(() => {});
        };

        for await (const chunk of synthesize({ uri: service.uri, text: text() })) {
            assertEquals([...chunk.audio], [1, 2]);
            break;
        }

        await service.settled();
        assertEquals(
            service.sessions[0].received.some((event) => event.type === "synthesize-stop"),
            false,
        );
    });
});

Deno.test("a text source that throws rejects with its error and closes the connection", async () => {
    await withService(async (session) => {
        await session.drain();
    }, async (service) => {
        const text = async function* (): AsyncGenerator<string> {
            yield "Hello.";

            throw new Error("the brain failed");
        };

        await assertRejects(
            () => Array.fromAsync(synthesize({ uri: service.uri, text: text() })),
            Error,
            "the brain failed",
        );
        await service.settled();
        assertEquals(service.sessions[0].received.map((event) => event.type), [
            "synthesize-start",
            "synthesize-chunk",
        ]);
    });
});

Deno.test("an error event rejects with a SpeechError", async () => {
    await withService(async (session) => {
        await session.until("synthesize-stop");
        await session.send({
            type: "error",
            data: { text: "Text is too long", code: "text-too-long" },
        });
        await session.drain();
    }, async (service) => {
        const error = await assertRejects(
            () => Array.fromAsync(synthesize({ uri: service.uri, text: pieces("Hi.") })),
            SpeechError,
            "Text is too long",
        );

        assertEquals(error.code, "text-too-long");
        await service.settled();
    });
});

Deno.test("a service that closes before synthesize-stopped rejects", async () => {
    await withService(async (session) => {
        await session.until("synthesize-stop");
        await session.send(audio([1, 2]));
        session.close();
    }, async (service) => {
        const received: Uint8Array[] = [];

        await assertRejects(
            async () => {
                for await (const chunk of synthesize({ uri: service.uri, text: pieces("Hi.") })) {
                    received.push(chunk.audio);
                }
            },
            Error,
            "closed the connection before it finished",
        );
        assertEquals(received, [new Uint8Array([1, 2])]);
    });
});

Deno.test("an audio chunk without a format rejects", async () => {
    await withService(async (session) => {
        await session.until("synthesize-stop");
        await session.send(audio([1, 2], { rate: 22050 }));
        await session.drain();
    }, async (service) => {
        await assertRejects(
            () => Array.fromAsync(synthesize({ uri: service.uri, text: pieces("Hi.") })),
            Error,
            "Invalid audio-chunk",
        );
        await service.settled();
    });
});

Deno.test("aborting rejects with the reason and closes the connection", async () => {
    const controller = new AbortController();
    const reached = Promise.withResolvers<void>();

    await withService(async (session) => {
        await session.until("synthesize-start");
        reached.resolve();
        await session.drain();
    }, async (service) => {
        const text = async function* (): AsyncGenerator<string> {
            await new Promise(() => {});
            yield "never";
        };
        const result = Array.fromAsync(
            synthesize({ uri: service.uri, text: text(), signal: controller.signal }),
        );

        await reached.promise;
        controller.abort(new Error("cancelled"));

        await assertRejects(() => result, Error, "cancelled");
        await service.settled();
    });
});

Deno.test("synthesize sends the language as a voice hint, and no voice without it", async () => {
    for (const language of ["fr", undefined]) {
        await withService(async (session) => {
            await session.until("synthesize-stop");
            await session.send({ type: "synthesize-stopped", data: {} });
            await session.drain();
        }, async (service) => {
            await Array.fromAsync(
                synthesize({ uri: service.uri, text: pieces("Salut."), language }),
            );
            await service.settled();

            const voice = language === undefined ? {} : { voice: { language } };

            assertEquals(service.sessions[0].received, [
                { type: "synthesize-start", data: voice },
                { type: "synthesize-chunk", data: { text: "Salut." } },
                { type: "synthesize", data: { text: "Salut.", ...voice } },
                { type: "synthesize-stop", data: {} },
            ]);
        });
    }
});

Deno.test("preloadVoices sends one lares-preload event and closes", async () => {
    await withService((session) => session.drain(), async (service) => {
        await preloadVoices({ uri: service.uri });
        await service.settled();

        assertEquals(service.sessions[0].received, [{ type: "lares-preload", data: {} }]);
    });
});
