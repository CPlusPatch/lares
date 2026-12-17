import { getLogger } from "@logtape/logtape";
import { upstreamAudio } from "@lares/protocol";
import { inLanguage } from "../language.ts";
import { type PushQueue, pushQueue } from "../speech/queue.ts";
import type { Transcript } from "../speech/stt.ts";
import type { Voice } from "../speech/voice.ts";
import type { ConversationEvent } from "./reducer.ts";
import { stripWakePhrase } from "./wake_phrase.ts";

const logger = getLogger(["lares", "conversation"]);

/** Seconds of audio after which the core ends an utterance the endpoint hasn't. */
export const maxUtteranceSeconds = 60;

const maxBytes = maxUtteranceSeconds * upstreamAudio.rate * upstreamAudio.width *
    upstreamAudio.channels;

/** Turns streamed upstream audio into text, and the language if the service says. */
export type Transcribe = (
    audio: AsyncIterable<Uint8Array>,
    signal: AbortSignal,
) => Promise<Transcript>;

type Utterance = {
    turn_id: string;
    confirmation_id?: string;
    wakeWord?: string;
    audio: PushQueue<Uint8Array>;
    controller: AbortController;
    signal: AbortSignal;
    bytes: number;
    ended: boolean;
};

/** The open utterance of a conversation, if any. */
export type Utterances = {
    /** Opens an utterance for `turn_id`, replacing the open one. It ends when `turn` aborts. */
    start: (
        utterance: { turn_id: string; confirmation_id?: string; wakeWord?: string },
        turn: AbortSignal,
    ) => void;
    /** Passes a frame to the open utterance, and ends it at the length limit. */
    audio: (frame: Uint8Array) => void;
    /** Ends the open utterance's audio. */
    end: () => void;
    /** Aborts the open utterance. */
    close: () => void;
};

/**
 * Streams the open utterance's audio to `transcribe` and dispatches `utterance_end` and then the
 * outcome. An aborted utterance dispatches nothing.
 */
export const utterances = (options: {
    transcribe: Transcribe;
    dispatch: (event: ConversationEvent) => void;
    /** The voice of a turn, to speak a failure. */
    voice: (turn_id: string) => Voice | undefined;
    /** The language of a turn. */
    language: (turn_id: string) => string;
    /** Records what the speech-to-text service heard about a turn's utterance. */
    heard: (turn_id: string, heard: { language?: string; confidence?: number }) => void;
}): Utterances => {
    let current: Utterance | undefined;

    const open = (): Utterance | undefined =>
        current && !current.ended && !current.signal.aborted ? current : undefined;

    const end = (utterance: Utterance): void => {
        if (utterance.ended) return;

        utterance.ended = true;
        utterance.audio.end();
        options.dispatch({ type: "utterance_end", turn_id: utterance.turn_id });
    };

    const succeed = (utterance: Utterance, heard: Transcript): void => {
        const { turn_id, confirmation_id, wakeWord } = utterance;
        const text = wakeWord === undefined ? heard.text : stripWakePhrase(heard.text, wakeWord);

        end(utterance);

        // A confirmation's answer doesn't change the turn's language and never goes to the router.
        if (confirmation_id === undefined) {
            options.heard(turn_id, { language: heard.language, confidence: heard.confidence });
            logger.debug("Turn {turn_id} was heard with confidence {confidence}", {
                turn_id,
                confidence: heard.confidence,
            });
        }

        options.dispatch({ type: "transcript", turn_id, text, confirmation_id });
    };

    const fail = async (utterance: Utterance, error: unknown): Promise<void> => {
        const { turn_id, confirmation_id } = utterance;
        const message = inLanguage({
            en: "I can't hear you right now. Please try again.",
            fr: "Je ne vous entends pas pour le moment. Veuillez réessayer.",
        }, options.language(turn_id));
        const voice = options.voice(turn_id);

        logger.error("Transcription for turn {turn_id} failed: {error}", { turn_id, error });
        end(utterance);

        voice?.say(message);

        if (confirmation_id === undefined) await voice?.finish();
        // The turn goes on, so its voice stays usable.
        else voice?.endStream();

        if (!utterance.signal.aborted) {
            options.dispatch({ type: "transcription_failed", turn_id, message, confirmation_id });
        }
    };

    const run = async (utterance: Utterance): Promise<void> => {
        try {
            let heard: Transcript;

            try {
                heard = await options.transcribe(utterance.audio.iterable, utterance.signal);
            } catch (error) {
                if (utterance.signal.aborted) return;

                return await fail(utterance, error);
            }

            if (!utterance.signal.aborted) succeed(utterance, heard);
        } finally {
            if (current === utterance) current = undefined;
        }
    };

    return {
        start: (
            utterance: { turn_id: string; confirmation_id?: string; wakeWord?: string },
            turn: AbortSignal,
        ): void => {
            current?.controller.abort(new Error("Utterance replaced"));

            const controller = new AbortController();
            const next: Utterance = {
                ...utterance,
                audio: pushQueue<Uint8Array>(),
                controller,
                signal: AbortSignal.any([turn, controller.signal]),
                bytes: 0,
                ended: false,
            };

            current = next;
            run(next).catch((error) =>
                logger.error("Utterance of turn {turn_id} broke: {error}", {
                    turn_id: next.turn_id,
                    error,
                })
            );
        },

        audio: (frame: Uint8Array): void => {
            const utterance = open();
            if (utterance === undefined) return;

            // The speech-to-text service rejects audio over the limit, so the last frame is cut.
            const kept = frame.subarray(0, maxBytes - utterance.bytes);

            utterance.audio.push(kept);
            utterance.bytes += kept.length;

            if (utterance.bytes >= maxBytes) end(utterance);
        },

        end: (): void => {
            const utterance = open();

            if (utterance) end(utterance);
        },

        close: (): void => current?.controller.abort(new Error("Session closed")),
    };
};
