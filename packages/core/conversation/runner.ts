import { getLogger } from "@logtape/logtape";
import type { CoreMessage } from "@lares/protocol";
import type { Brain, BrainTier } from "../brain/brain.ts";
import type { Aside } from "../brain/conversations.ts";
import type { HomeAssistantConversation } from "../home_assistant/conversation.ts";
import type { Voice } from "../speech/voice.ts";
import { inLanguage } from "../language.ts";
import type { Confirm } from "../tools/gateway.ts";
import { acknowledgements } from "./acknowledgement.ts";
import { type ControlWord, controlWord } from "./control_words.ts";
import { type ConversationEvent, type Effect, idle, reduce } from "./reducer.ts";
import { type Transcribe, utterances } from "./utterance.ts";

const logger = getLogger(["lares", "conversation"]);

/** Who answers a turn: a control word, Home Assistant's fast path or the brain. */
export type Route = "control" | "home_assistant" | "brain";

/** One conversation: what an endpoint connection drives. */
export type ConversationSession = {
    /** Starts a turn from the user's text, cancelling the current one. */
    text: (text: string) => void;
    /** Answers a `confirmation_request`. */
    answer: (confirmation_id: string, approved: boolean) => void;
    /** Cancels `turn_id`, or the current turn without it. */
    cancel: (turn_id?: string) => void;
    /**
     * Opens an utterance. It starts a turn, cancelling the current one, except while a
     * confirmation is pending: then it answers that. `wakeWord` is stripped from the transcript.
     */
    wake: (wakeWord?: string) => void;
    /** Adds PCM to the open utterance. A frame with no open utterance is dropped. */
    audio: (frame: Uint8Array) => void;
    /** Ends the open utterance's audio. */
    endUtterance: () => void;
    /** Stops everything and sends nothing more. */
    close: () => void;
};

/**
 * Runs a conversation: feeds events to the reducer and carries out its effects. `brain` gets the
 * `Confirm` that asks this conversation's user, and an `endConversation` that marks a turn so its
 * `done` tells the endpoint not to listen for a follow-up. `voice` makes the voice that speaks a
 * turn's reply. `transcribe` turns an utterance into text. The fixed lines of a turn come in the
 * language the speech-to-text service detected for it, else in `defaultLanguage`. `speaker` says
 * whether the endpoint has a speaker, so "louder" and "quieter" can act. `startOver` begins a new
 * brain conversation; without it, "start over" goes to the brain like any phrase. `homeAssistant`
 * offers each turn that isn't a control word to Home Assistant first, unless the speech-to-text
 * confidence is below `minConfidence`. When it handles the turn, its speech is the reply, the brain
 * isn't called, and `handled` gets the exchange. `onRoute` hears the route of each turn, once it
 * is known and before the brain starts.
 */
export const conversationRunner = (options: {
    send: (message: CoreMessage) => void;
    brain: (confirm: Confirm, endConversation: (turn_id: string) => void) => Brain;
    tier: BrainTier;
    transcribe: Transcribe;
    confirmationTimeoutMs: number;
    /** The language of a turn that has no detected one. */
    defaultLanguage: string;
    speaker: boolean;
    startOver?: (signal: AbortSignal) => Promise<void>;
    homeAssistant?: {
        ask: HomeAssistantConversation;
        minConfidence: number;
        /** Called with each exchange Home Assistant handled. */
        handled: (exchange: Aside) => void;
    };
    voice?: (turn: { turn_id: string; signal: AbortSignal }) => Voice;
    onRoute?: (route: Route) => void;
    newId?: () => string;
    now?: () => Date;
}): ConversationSession => {
    const newId = options.newId ?? (() => crypto.randomUUID());
    const now = options.now ?? (() => new Date());
    const turns = new Map<string, {
        controller: AbortController;
        voice?: Voice;
        language?: string;
        confidence?: number;
        ends?: boolean;
    }>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const resolvers = new Map<string, (approved: boolean) => void>();
    const queue: ConversationEvent[] = [];
    let state = idle;
    let draining = false;
    let wakeWord: string | undefined;
    let closed = false;
    let lastReply: string | undefined;

    const languageOf = (turn_id: string): string =>
        turns.get(turn_id)?.language ?? options.defaultLanguage;

    const confirm: Confirm = (request, signal) =>
        new Promise<boolean>((resolve, reject) => {
            signal.throwIfAborted();

            const confirmation_id = newId();
            const expires_at = new Date(now().getTime() + options.confirmationTimeoutMs);
            const aborted = () => {
                resolvers.delete(confirmation_id);
                reject(signal.reason);
            };

            signal.addEventListener("abort", aborted, { once: true });
            resolvers.set(confirmation_id, (approved) => {
                signal.removeEventListener("abort", aborted);
                resolve(approved);
            });
            dispatch({
                type: "confirmation_needed",
                turn_id: request.turn_id,
                confirmation_id,
                question: request.question(languageOf(request.turn_id)),
                expires_at: expires_at.toISOString(),
            });
        });

    const endConversation = (turn_id: string) => {
        const turn = turns.get(turn_id);

        if (turn) turn.ends = true;
    };

    const brain = options.brain(confirm, endConversation);
    const acknowledgement = acknowledgements();

    const utterance = utterances({
        transcribe: options.transcribe,
        dispatch: (event) => dispatch(event),
        voice: (turn_id) => turns.get(turn_id)?.voice,
        language: languageOf,
        heard: (turn_id, { language, confidence }) => {
            const turn = turns.get(turn_id);
            if (!turn) return;

            if (language !== undefined) {
                turn.language = language;
                turn.voice?.speakIn(language);
            }

            turn.confidence = confidence;
        },
    });

    // A turn's entry lives from its start until it is aborted or its brain ends.
    const openTurn = (turn_id: string) => {
        const existing = turns.get(turn_id);
        if (existing) return existing;

        const controller = new AbortController();
        const voice = options.voice?.({ turn_id, signal: controller.signal });
        const turn = { controller, voice };

        turns.set(turn_id, turn);

        return turn;
    };

    // The line a control word answers with ("" for none), or `undefined` when the brain should answer.
    const controlLine = async (
        word: ControlWord,
        turn_id: string,
        signal: AbortSignal,
    ): Promise<string | undefined> => {
        const language = languageOf(turn_id);

        switch (word) {
            case "stop":
                return "";

            case "repeat":
                return lastReply ?? inLanguage({
                    en: "I haven't said anything yet.",
                    fr: "Je n'ai encore rien dit.",
                }, language);

            case "start_over":
                if (!options.startOver) return undefined;

                await options.startOver(signal);
                signal.throwIfAborted();
                lastReply = undefined;

                return inLanguage({
                    en: "Very well, a fresh start.",
                    fr: "Très bien, reprenons depuis le début.",
                }, language);

            case "louder":
            case "quieter":
                if (!options.speaker) {
                    return inLanguage({
                        en: "There's no speaker here to adjust.",
                        fr: "Il n'y a pas de haut-parleur à régler ici.",
                    }, language);
                }

                if (!signal.aborted) {
                    options.send({
                        type: "volume",
                        turn_id,
                        change: word === "louder" ? "up" : "down",
                    });
                }

                return "";
        }
    };

    // Home Assistant's speech, or `undefined` when the brain should answer.
    const homeAssistantLine = async (
        turn_id: string,
        prompt: string,
        signal: AbortSignal,
    ): Promise<string | undefined> => {
        const { homeAssistant } = options;
        const confidence = turns.get(turn_id)?.confidence;

        if (!homeAssistant) return undefined;
        if (confidence !== undefined && confidence < homeAssistant.minConfidence) return undefined;

        const line = await homeAssistant.ask({
            text: prompt,
            language: languageOf(turn_id),
            signal,
        });

        return signal.aborted ? undefined : line;
    };

    const runTurn = async (
        turn_id: string,
        prompt: string,
        signal: AbortSignal,
        voice: Voice | undefined,
    ): Promise<void> => {
        let said = false;
        const onSlowTool = () => {
            if (!said) {
                said = true;
                voice?.say(acknowledgement(languageOf(turn_id)));
            }

            // While a stream is open, the endpoint expects speech and holds its "still working" tick.
            voice?.endStream();
        };

        try {
            const word = controlWord(prompt);
            const line = word && await controlLine(word, turn_id, signal);
            const fast = line === undefined
                ? await homeAssistantLine(turn_id, prompt, signal)
                : undefined;
            let reply = "";

            if (!signal.aborted) {
                options.onRoute?.(
                    line !== undefined
                        ? "control"
                        : fast !== undefined
                        ? "home_assistant"
                        : "brain",
                );
            }

            if (fast !== undefined) {
                reply = fast;
                dispatch({ type: "brain_delta", turn_id, text: fast });
                try {
                    options.homeAssistant?.handled({ user: prompt, reply: fast });
                } catch (error) {
                    // The reply is out already, so only the brain's context misses it.
                    logger.warn("Keeping Home Assistant's exchange failed: {error}", { error });
                }
            } else if (line === undefined) {
                for await (
                    const text of brain.stream({
                        turn_id,
                        prompt,
                        tier: options.tier,
                        signal,
                        onSlowTool,
                    })
                ) {
                    if (text.trim()) said = true;
                    reply += text;
                    dispatch({ type: "brain_delta", turn_id, text });
                }
            } else if (line && !signal.aborted) {
                dispatch({ type: "brain_delta", turn_id, text: line });
            }

            // `done` waits for the audio, so the turn stays `replying` meanwhile.
            await voice?.finish();
            if (!signal.aborted) {
                if (reply.trim()) lastReply = reply;

                dispatch({
                    type: "brain_done",
                    turn_id,
                    ends_conversation: word === "stop" ? true : turns.get(turn_id)?.ends,
                });
            }
        } catch (error) {
            // The reducer already reported a cancelled turn.
            if (signal.aborted) return;

            logger.error("Turn {turn_id} failed: {error}", { turn_id, error });

            const message = inLanguage({
                en: "I couldn't answer that. Please try again.",
                fr: "Je n'ai pas pu répondre. Veuillez réessayer.",
            }, languageOf(turn_id));

            voice?.say(`\n${message}`);
            await voice?.finish();
            if (!signal.aborted) dispatch({ type: "brain_failed", turn_id, message });
        } finally {
            // Rejects confirmations still pending; every dispatch above is guarded by `signal.aborted`.
            turns.get(turn_id)?.controller.abort(new Error("Turn ended"));
            turns.delete(turn_id);
        }
    };

    const speak = (message: CoreMessage): void => {
        if (message.type !== "reply_delta" && message.type !== "confirmation_request") return;

        const voice = turns.get(message.turn_id)?.voice;

        if (message.type === "reply_delta") return voice?.say(message.text);

        // The question ends the stream, so an endpoint knows from `audio_stop` when to listen.
        voice?.say(`\n${message.question}`);
        voice?.endStream();
    };

    const execute = (effect: Effect): void => {
        switch (effect.type) {
            case "send":
                options.send(effect.message);
                speak(effect.message);
                break;

            case "start_brain": {
                const { controller, voice } = openTurn(effect.turn_id);

                runTurn(effect.turn_id, effect.prompt, controller.signal, voice).catch((error) =>
                    logger.error("Turn {turn_id} broke: {error}", {
                        turn_id: effect.turn_id,
                        error,
                    })
                );
                break;
            }

            case "start_transcription": {
                const { turn_id, confirmation_id } = effect;

                utterance.start(
                    { turn_id, confirmation_id, wakeWord },
                    openTurn(turn_id).controller.signal,
                );
                break;
            }

            case "abort_turn":
                turns.get(effect.turn_id)?.controller.abort(new Error("Turn cancelled"));
                turns.delete(effect.turn_id);
                break;

            case "resolve_confirmation":
                resolvers.get(effect.confirmation_id)?.(effect.approved);
                resolvers.delete(effect.confirmation_id);
                break;

            case "start_confirmation_timer": {
                const { confirmation_id } = effect;
                const delay = Math.max(0, Date.parse(effect.expires_at) - now().getTime());

                timers.set(
                    confirmation_id,
                    setTimeout(() => {
                        timers.delete(confirmation_id);
                        dispatch({ type: "confirmation_expired", confirmation_id });
                    }, delay),
                );
                break;
            }

            case "clear_confirmation_timer":
                clearTimeout(timers.get(effect.confirmation_id));
                timers.delete(effect.confirmation_id);
                break;
        }
    };

    const dispatch = (event: ConversationEvent): void => {
        if (closed) return;

        // Effects can raise events (aborting a turn, resolving a confirmation) while one is running.
        queue.push(event);
        if (draining) return;

        draining = true;
        try {
            for (let next = queue.shift(); next && !closed; next = queue.shift()) {
                const [after, effects] = reduce(state, next);
                state = after;

                for (const effect of effects) {
                    try {
                        execute(effect);
                    } catch (error) {
                        logger.error("Effect {effect} failed: {error}", {
                            effect: effect.type,
                            error,
                        });
                    }
                }
            }
        } finally {
            draining = false;
        }
    };

    return {
        text: (text) => {
            if (!closed) dispatch({ type: "user_text", turn_id: newId(), text });
        },

        answer: (confirmation_id, approved) =>
            dispatch({ type: "confirmation_answered", confirmation_id, approved }),

        cancel: (turn_id) => dispatch({ type: "cancel", turn_id }),

        wake: (word) => {
            if (closed) return;

            wakeWord = word;
            dispatch({ type: "wake", turn_id: newId() });
        },

        audio: (frame) => utterance.audio(frame),

        endUtterance: () => utterance.end(),

        close: () => {
            if (closed) return;
            closed = true;

            utterance.close();

            for (const timer of timers.values()) clearTimeout(timer);
            timers.clear();

            for (const turn of turns.values()) turn.controller.abort(new Error("Session closed"));
        },
    };
};
