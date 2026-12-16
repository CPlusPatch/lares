import { getLogger } from "@logtape/logtape";
import { type CoreMessage, downstreamAudio } from "@lares/protocol";
import type { AudioChunk } from "./audio.ts";

const logger = getLogger(["lares", "speech"]);

/** What the user is told when speech fails. */
const unavailable = "Speech is unavailable right now, so the reply is text only.";

/** Speaks one turn's reply. */
export type Voice = {
    /** Adds text to the open stream. The first text that isn't only whitespace opens a stream. */
    say: (text: string) => void;
    /** Ends the open stream's text. Later text opens a new stream, after this one has finished. */
    endStream: () => void;
    /** Ends the open stream and resolves once every stream has settled or the turn aborted. */
    finish: () => Promise<void>;
};

/** A queue of text that `synthesize` reads, which `push` can keep filling after it stops reading. */
const textQueue = () => {
    const items: string[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    let stopped = false;

    const notify = (): void => {
        wake?.();
        wake = undefined;
    };

    const iterable: AsyncIterable<string> = {
        [Symbol.asyncIterator]: () => ({
            next: async () => {
                for (;;) {
                    const value = items.shift();
                    if (value !== undefined) return { done: false, value };
                    if (ended || stopped) return { done: true, value: undefined };

                    await new Promise<void>((resolve) => wake = resolve);
                }
            },
            return: () => {
                stopped = true;
                items.length = 0;
                notify();

                return Promise.resolve({ done: true, value: undefined });
            },
        }),
    };

    return {
        iterable,
        push: (text: string): void => {
            if (ended || stopped) return;

            items.push(text);
            notify();
        },
        end: (): void => {
            ended = true;
            notify();
        },
        stop: (): void => {
            stopped = true;
            items.length = 0;
            notify();
        },
    };
};

/**
 * One turn's voice: each stream is one `synthesize` call, run one at a time. A failure sends one
 * `speech_unavailable` error and ends speech for the turn. Nothing is sent once `signal` aborts.
 */
export const turnVoice = (options: {
    turn_id: string;
    signal: AbortSignal;
    synthesize: (text: AsyncIterable<string>, signal: AbortSignal) => AsyncIterable<AudioChunk>;
    send: (message: CoreMessage) => void;
    sendAudio: (audio: Uint8Array) => void;
}): Voice => {
    const { turn_id, signal } = options;
    const aborted = new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
    });

    let open: ReturnType<typeof textQueue> | undefined;
    let tail: Promise<void> = Promise.resolve();
    let failed = false;
    let finished = false;

    const send = (message: CoreMessage): void => {
        if (!signal.aborted) options.send(message);
    };

    const fail = (error: unknown, started: boolean): void => {
        failed = true;
        logger.error("Speech for turn {turn_id} failed: {error}", { turn_id, error });

        try {
            if (started) send({ type: "audio_stop", turn_id });
            send({ type: "error", code: "speech_unavailable", message: unavailable, turn_id });
        } catch (sendError) {
            logger.error("Reporting the speech failure of turn {turn_id} failed: {error}", {
                turn_id,
                error: sendError,
            });
        }
    };

    const runStream = async (text: AsyncIterable<string>): Promise<void> => {
        let rate: number | undefined;
        let started = false;

        try {
            for await (const chunk of options.synthesize(text, signal)) {
                if (signal.aborted) return;

                if (
                    chunk.width !== downstreamAudio.width ||
                    chunk.channels !== downstreamAudio.channels
                ) {
                    throw new Error(
                        `The audio is ${chunk.width * 8}-bit with ${chunk.channels} channels, ` +
                            `not ${downstreamAudio.width * 8}-bit mono.`,
                    );
                }

                rate ??= chunk.rate;
                if (chunk.rate !== rate) {
                    throw new Error(`The audio rate changed from ${rate} to ${chunk.rate}.`);
                }
                if (chunk.audio.length === 0) continue;

                if (!started) {
                    started = true;
                    send({ type: "audio_start", turn_id, rate });
                }
                if (!signal.aborted) options.sendAudio(chunk.audio);
            }

            if (started) send({ type: "audio_stop", turn_id });
        } catch (error) {
            if (!signal.aborted) fail(error, started);
        }
    };

    const openStream = (): ReturnType<typeof textQueue> => {
        const queue = textQueue();
        const run = (): Promise<void> =>
            failed || signal.aborted ? Promise.resolve() : runStream(queue.iterable);

        // Whatever ends the stream, text said after that is dropped.
        tail = tail.then(run).finally(queue.stop);

        return queue;
    };

    const endStream = (): void => {
        open?.end();
        open = undefined;
    };

    return {
        say: (text) => {
            if (failed || finished || signal.aborted) return;

            if (open === undefined) {
                if (text.trim() === "") return;

                open = openStream();
            }

            open.push(text);
        },

        endStream,

        finish: async () => {
            finished = true;
            endStream();

            await Promise.race([tail, aborted]);
        },
    };
};
