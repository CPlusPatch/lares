import { getLogger } from "@logtape/logtape";
import { z } from "zod";
import { SpeechError } from "./errors.ts";
import { connect, type WyomingConnection, type WyomingEvent } from "./wyoming.ts";

const logger = getLogger(["lares", "speech"]);

const stopSignal = Symbol("stop");

const errorData = z.object({
    text: z.string().catch("The speech service reported an error."),
    code: z.string().optional().catch(undefined),
});

/**
 * Calls `each` for every item of `source` until it ends or `stop` aborts. It then calls the
 * source's `return()` without waiting for it, since a source blocked in `next()` never answers.
 */
export const consume = async <T>(
    source: AsyncIterable<T>,
    stop: AbortSignal,
    each: (item: T) => Promise<void>,
): Promise<void> => {
    const iterator = source[Symbol.asyncIterator]();
    const stopped = new Promise<typeof stopSignal>((resolve) => {
        if (stop.aborted) resolve(stopSignal);
        else stop.addEventListener("abort", () => resolve(stopSignal), { once: true });
    });

    try {
        while (!stop.aborted) {
            const result = await Promise.race([iterator.next(), stopped]);
            if (result === stopSignal || result.done) return;

            await each(result.value);
        }
    } finally {
        iterator.return?.().catch((error: unknown) => {
            logger.warning("Closing an audio or text source failed: {error}", { error });
        });
    }
};

/**
 * Connects to `uri` and runs `send` while yielding the events the service sends, so a service that
 * answers while it is still being sent to can't block either side. An `error` event throws a
 * `SpeechError`, and any other failure gives way to one in `send`.
 * The connection closes when the generator ends or is closed, and `stop` aborts at that point.
 */
export const exchange = async function* (options: {
    uri: string;
    signal?: AbortSignal;
    send: (connection: WyomingConnection, stop: AbortSignal) => Promise<void>;
}): AsyncGenerator<WyomingEvent> {
    const connection = await connect(options.uri, { signal: options.signal });
    const stop = new AbortController();
    const failures: unknown[] = [];

    // A failed send closes the connection, which ends the read that is waiting.
    const sending = options.send(connection, stop.signal).catch((error: unknown) => {
        failures.push(error);
        connection.close();
    });

    try {
        try {
            for await (const event of connection.events()) {
                if (event.type === "error") {
                    const { text, code } = errorData.parse(event.data);

                    throw new SpeechError(text, { code });
                }

                yield event;
            }
        } catch (error) {
            // A service can report an error and hang up mid-send. Its report says more than the failed send.
            if (error instanceof SpeechError || failures.length === 0) throw error;

            throw failures[0];
        }

        if (failures.length > 0) throw failures[0];
    } finally {
        stop.abort();
        connection.close();
        await sending;
    }
};
