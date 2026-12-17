import { getLogger } from "@logtape/logtape";
import { type CoreMessage, downstreamAudio } from "@lares/protocol";
import type { AudioChunk } from "./audio.ts";
import { inLanguage } from "../language.ts";
import { type PushQueue, pushQueue } from "./queue.ts";

const logger = getLogger(["lares", "speech"]);

/** What the user is told when speech fails. */
const unavailable = {
    en: "Speech is unavailable right now, so the reply is text only.",
    fr: "La voix est indisponible pour le moment, la réponse sera donc écrite.",
};

/** Speaks one turn's reply. */
export type Voice = {
    /** Sets the language of the streams opened after this. */
    speakIn: (language: string) => void;
    /** Adds text to the open stream. The first text that isn't only whitespace opens a stream. */
    say: (text: string) => void;
    /** Ends the open stream's text. Later text opens a new stream, after this one has finished. */
    endStream: () => void;
    /** Ends the open stream and resolves once every stream has settled or the turn aborted. */
    finish: () => Promise<void>;
};

/**
 * One turn's voice: each stream is one `synthesize` call, run one at a time. A failure sends one
 * `speech_unavailable` error and ends speech for the turn. Nothing is sent once `signal` aborts.
 * The error is worded in the language of `speakIn`, else in `defaultLanguage`.
 */
export const turnVoice = (options: {
    turn_id: string;
    signal: AbortSignal;
    defaultLanguage: string;
    synthesize: (
        text: AsyncIterable<string>,
        signal: AbortSignal,
        language?: string,
    ) => AsyncIterable<AudioChunk>;
    send: (message: CoreMessage) => void;
    sendAudio: (audio: Uint8Array) => void;
}): Voice => {
    const { turn_id, signal } = options;
    const aborted = new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
    });

    let open: PushQueue<string> | undefined;
    let tail: Promise<void> = Promise.resolve();
    let language: string | undefined;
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
            send({
                type: "error",
                code: "speech_unavailable",
                message: inLanguage(unavailable, language ?? options.defaultLanguage),
                turn_id,
            });
        } catch (sendError) {
            logger.error("Reporting the speech failure of turn {turn_id} failed: {error}", {
                turn_id,
                error: sendError,
            });
        }
    };

    const runStream = async (text: AsyncIterable<string>, language?: string): Promise<void> => {
        let rate: number | undefined;
        let started = false;

        try {
            for await (const chunk of options.synthesize(text, signal, language)) {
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

    const openStream = (): PushQueue<string> => {
        const queue = pushQueue<string>();
        const streamLanguage = language;
        const run = (): Promise<void> =>
            failed || signal.aborted
                ? Promise.resolve()
                : runStream(queue.iterable, streamLanguage);

        // Whatever ends the stream, text said after that is dropped.
        tail = tail.then(run).finally(queue.stop);

        return queue;
    };

    const endStream = (): void => {
        open?.end();
        open = undefined;
    };

    return {
        speakIn: (next) => {
            language = next;
        },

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
