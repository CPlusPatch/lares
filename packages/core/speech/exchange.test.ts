import { assertEquals, assertRejects } from "@std/assert";
import { SpeechError } from "./errors.ts";
import { exchange } from "./exchange.ts";
import { withService } from "./test_service.ts";

Deno.test("the service's own error is thrown even when sending failed too", async () => {
    const sendFailed = Promise.withResolvers<void>();

    await withService(async (session) => {
        await session.send(
            { type: "info", data: {} },
            { type: "error", data: { text: "too long", code: "audio-too-long" } },
        );
        await session.drain();
    }, async (service) => {
        const events = exchange({
            uri: service.uri,
            send: async () => {
                await sendFailed.promise;

                throw new Error("Broken pipe");
            },
        });

        assertEquals((await events.next()).value?.type, "info");

        // The rejection is queued before the read continues, so both failures are in.
        sendFailed.resolve();

        const error = await assertRejects(() => events.next(), SpeechError, "too long");
        assertEquals(error.code, "audio-too-long");
    });
});
