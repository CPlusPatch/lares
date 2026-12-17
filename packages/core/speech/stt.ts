import { z } from "zod";
import type { AudioFormat } from "./audio.ts";
import { consume, exchange } from "./exchange.ts";

const transcript = z.object({
    text: z.string(),
    language: z.string().nullish(),
    lares_confidence: z.number().min(0).max(1).nullish(),
});

/** What the speech-to-text service heard. `confidence` is in [0, 1]. */
export type Transcript = { text: string; language?: string; confidence?: number };

/**
 * Sends `audio` (PCM in `format`) to the speech-to-text service at `uri` and returns the text it
 * hears, with its language and confidence if the service sends them. The service can answer before
 * the audio ends, and then the rest isn't sent.
 */
export const transcribe = async (options: {
    uri: string;
    audio: AsyncIterable<Uint8Array>;
    format: AudioFormat;
    signal?: AbortSignal;
}): Promise<Transcript> => {
    const { rate, width, channels } = options.format;
    const format = { rate, width, channels };

    const events = exchange({
        uri: options.uri,
        signal: options.signal,
        send: async (connection, stop) => {
            await connection.send({ type: "transcribe", data: {} });
            await connection.send({ type: "audio-start", data: format });
            await consume(
                options.audio,
                stop,
                (audio) => connection.send({ type: "audio-chunk", data: format, payload: audio }),
            );

            if (!stop.aborted) await connection.send({ type: "audio-stop", data: {} });
        },
    });

    for await (const event of events) {
        if (event.type !== "transcript") continue;

        const parsed = transcript.safeParse(event.data);
        if (!parsed.success) {
            throw new Error(
                `Invalid transcript from ${options.uri}: ${z.prettifyError(parsed.error)}`,
            );
        }

        return {
            text: parsed.data.text,
            language: parsed.data.language ?? undefined,
            confidence: parsed.data.lares_confidence ?? undefined,
        };
    }

    throw new Error(
        `The speech-to-text service at ${options.uri} closed the connection before it sent a transcript.`,
    );
};
