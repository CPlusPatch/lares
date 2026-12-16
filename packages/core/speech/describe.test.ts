import { assertEquals, assertRejects } from "@std/assert";
import { describe, type ServiceInfo } from "./describe.ts";
import { SpeechError } from "./errors.ts";
import { withService } from "./test_service.ts";

const answering = async (data: Record<string, unknown>, service: ServiceInfo): Promise<void> => {
    await withService(async (session) => {
        await session.until("describe");
        await session.send({ type: "info", data });
        await session.drain();
    }, async ({ uri, settled, sessions }) => {
        assertEquals(await describe({ uri }), service);
        await settled();
        assertEquals(sessions[0].received, [{ type: "describe", data: {} }]);
    });
};

const program = (streaming?: unknown): Record<string, unknown> => ({
    name: "p",
    installed: true,
    ...(streaming === undefined ? {} : { supports_synthesize_streaming: streaming }),
});

Deno.test("a speech-to-text service has stt and no streaming tts", async () => {
    await answering({ asr: [program()] }, { stt: true, streamingTts: false });
});

Deno.test("a text-to-speech service that streams has streaming tts", async () => {
    await answering({ tts: [program(true)] }, { stt: false, streamingTts: true });
});

Deno.test("streaming tts needs only one program to support it", async () => {
    await answering({ tts: [program(false), program(), program(true)] }, {
        stt: false,
        streamingTts: true,
    });
});

Deno.test("a text-to-speech service that doesn't stream says so", async () => {
    await answering({ tts: [program(false)] }, { stt: false, streamingTts: false });
    await answering({ tts: [program()] }, { stt: false, streamingTts: false });
});

Deno.test("a service with both reports both", async () => {
    await answering({ asr: [program()], tts: [program(true)], version: "1", wake: [] }, {
        stt: true,
        streamingTts: true,
    });
});

Deno.test("missing, empty or malformed lists mean false", async () => {
    const none = { stt: false, streamingTts: false };

    await answering({}, none);
    await answering({ asr: [], tts: [] }, none);
    await answering({ asr: null, tts: "none" }, none);
    await answering({ tts: [5] }, none);
    await answering({ tts: [{ supports_synthesize_streaming: "yes" }] }, none);
});

Deno.test("describe ignores events before the info", async () => {
    await withService(async (session) => {
        await session.until("describe");
        await session.send({ type: "ping", data: {} }, {
            type: "info",
            data: { asr: [program()] },
        });
        await session.drain();
    }, async (service) => {
        assertEquals(await describe({ uri: service.uri }), { stt: true, streamingTts: false });
        await service.settled();
    });
});

Deno.test("describe rejects on an error event, and when the service closes first", async () => {
    await withService(async (session) => {
        await session.until("describe");
        await session.send({ type: "error", data: { text: "Not ready" } });
        await session.drain();
    }, async (service) => {
        await assertRejects(() => describe({ uri: service.uri }), SpeechError, "Not ready");
        await service.settled();
    });

    await withService(async (session) => {
        await session.until("describe");
        session.close();
    }, async (service) => {
        await assertRejects(
            () => describe({ uri: service.uri }),
            Error,
            "closed the connection before it sent its info",
        );
    });
});

Deno.test("describe rejects with the reason when aborted before it starts", async () => {
    await withService(async () => {}, async (service) => {
        await assertRejects(
            () => describe({ uri: service.uri, signal: AbortSignal.abort(new Error("cancelled")) }),
            Error,
            "cancelled",
        );
        assertEquals(service.sessions.length, 0);
    });
});
