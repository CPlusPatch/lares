import { getLogger } from "@logtape/logtape";
import type { CoreMessage } from "@lares/protocol";
import type { Brain, BrainTier } from "../brain/brain.ts";
import type { Voice } from "../speech/voice.ts";
import type { Confirm } from "../tools/gateway.ts";
import { type ConversationEvent, type Effect, idle, reduce } from "./reducer.ts";

const logger = getLogger(["lares", "conversation"]);

/** One conversation: what an endpoint connection drives. */
export type ConversationSession = {
    /** Starts a turn from the user's text, cancelling the current one. */
    text: (text: string) => void;
    /** Answers a `confirmation_request`. */
    answer: (confirmation_id: string, approved: boolean) => void;
    /** Cancels `turn_id`, or the current turn without it. */
    cancel: (turn_id?: string) => void;
    /** Stops everything and sends nothing more. */
    close: () => void;
};

/**
 * Runs a conversation: feeds events to the reducer and carries out its effects. `brain` gets the
 * `Confirm` that asks this conversation's user. `voice` makes the voice that speaks a turn's reply.
 */
export const conversationRunner = (options: {
    send: (message: CoreMessage) => void;
    brain: (confirm: Confirm) => Brain;
    tier: BrainTier;
    confirmationTimeoutMs: number;
    voice?: (turn: { turn_id: string; signal: AbortSignal }) => Voice;
    newId?: () => string;
    now?: () => Date;
}): ConversationSession => {
    const newId = options.newId ?? (() => crypto.randomUUID());
    const now = options.now ?? (() => new Date());
    const turns = new Map<string, { controller: AbortController; voice?: Voice }>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const resolvers = new Map<string, (approved: boolean) => void>();
    const queue: ConversationEvent[] = [];
    let state = idle;
    let draining = false;
    let closed = false;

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
                question: request.question,
                expires_at: expires_at.toISOString(),
            });
        });

    const brain = options.brain(confirm);

    const runTurn = async (
        turn_id: string,
        prompt: string,
        signal: AbortSignal,
        voice: Voice | undefined,
    ): Promise<void> => {
        try {
            for await (
                const text of brain.stream({ turn_id, prompt, tier: options.tier, signal })
            ) {
                dispatch({ type: "brain_delta", turn_id, text });
            }

            // `done` waits for the audio, so the turn stays `replying` meanwhile.
            await voice?.finish();
            if (!signal.aborted) dispatch({ type: "brain_done", turn_id });
        } catch (error) {
            // The reducer already reported a cancelled turn.
            if (signal.aborted) return;

            logger.error("Turn {turn_id} failed: {error}", { turn_id, error });

            const message = "I couldn't answer that. Please try again.";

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
                const controller = new AbortController();
                const voice = options.voice?.({
                    turn_id: effect.turn_id,
                    signal: controller.signal,
                });

                turns.set(effect.turn_id, { controller, voice });
                runTurn(effect.turn_id, effect.prompt, controller.signal, voice).catch((error) =>
                    logger.error("Turn {turn_id} broke: {error}", {
                        turn_id: effect.turn_id,
                        error,
                    })
                );
                break;
            }

            case "abort_turn":
                turns.get(effect.turn_id)?.controller.abort(new Error("Turn cancelled"));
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

        close: () => {
            if (closed) return;
            closed = true;

            for (const timer of timers.values()) clearTimeout(timer);
            timers.clear();

            for (const turn of turns.values()) turn.controller.abort(new Error("Session closed"));
        },
    };
};
