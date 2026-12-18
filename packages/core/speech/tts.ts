import { z } from "zod";
import type { AudioChunk } from "./audio.ts";
import { consume, exchange } from "./exchange.ts";
import { connect } from "./wyoming.ts";

const audioFormat = z.object({
    rate: z.number().int().positive(),
    width: z.number().int().positive(),
    channels: z.number().int().positive(),
});

/**
 * Sends `text` to the text-to-speech service at `uri` and yields the audio it makes, as it makes
 * it. `language` is a hint for the voice. Stop iterating to cancel: that closes the connection.
 */
export const synthesize = async function* (options: {
    uri: string;
    text: AsyncIterable<string>;
    language?: string;
    signal?: AbortSignal;
}): AsyncGenerator<AudioChunk> {
    const voice = options.language === undefined ? {} : { voice: { language: options.language } };
    const events = exchange({
        uri: options.uri,
        signal: options.signal,
        send: async (connection, stop) => {
            let full = "";

            await connection.send({ type: "synthesize-start", data: voice });
            await consume(options.text, stop, async (piece) => {
                if (piece === "") return;

                full += piece;
                await connection.send({ type: "synthesize-chunk", data: { text: piece } });
            });

            if (stop.aborted) return;

            // Services that don't stream use this; streaming ones ignore it.
            await connection.send({ type: "synthesize", data: { text: full, ...voice } });
            await connection.send({ type: "synthesize-stop", data: {} });
        },
    });

    for await (const event of events) {
        if (event.type === "synthesize-stopped") return;
        if (event.type !== "audio-chunk") continue;

        const format = audioFormat.safeParse(event.data);
        if (!format.success) {
            throw new Error(
                `Invalid audio-chunk from ${options.uri}: ${z.prettifyError(format.error)}`,
            );
        }

        const { rate, width, channels } = format.data;

        yield { audio: event.payload ?? new Uint8Array(), rate, width, channels };
    }

    throw new Error(
        `The text-to-speech service at ${options.uri} closed the connection before it finished.`,
    );
};

/**
 * Asks the text-to-speech service at `uri` to load its voices ahead of the first `synthesize`.
 * Services that don't know the `lares-preload` event ignore it.
 */
export const preloadVoices = async (
    options: { uri: string; signal?: AbortSignal },
): Promise<void> => {
    const connection = await connect(options.uri, { signal: options.signal });

    try {
        await connection.send({ type: "lares-preload", data: {} });
    } finally {
        connection.close();
    }
};
