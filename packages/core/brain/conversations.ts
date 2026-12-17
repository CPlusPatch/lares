import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { ConversationStore } from "../store/conversations.ts";
import { ownerLock } from "./owner_lock.ts";

/** The SDK options that tie a query to a stored conversation. */
export type SessionOptions = Pick<
    Options,
    "sessionStore" | "sessionId" | "resume" | "persistSession"
>;

/** A request Home Assistant answered itself, and its reply. */
export type Aside = { readonly user: string; readonly reply: string };

/** A conversation held by one turn, until `release`. */
export type HeldConversation = {
    session: SessionOptions;
    /** The asides made since the last turn that read them. */
    asides: readonly Aside[];
    /** Marks `asides` as read by the brain, so the next turn doesn't get them again. */
    asidesRead: () => void;
    release: () => void;
};

/** How a brain turn gets its conversation. */
export type BrainConversation = {
    /**
     * Waits for the owner's earlier turns to end, then picks the conversation to continue. Rejects
     * with `signal.reason` if `signal` aborts first. The caller releases when its turn has ended.
     */
    begin: (signal: AbortSignal) => Promise<HeldConversation>;
    /**
     * Waits for the owner's earlier turns to end, then makes the next turn start a new
     * conversation. Rejects with `signal.reason` if `signal` aborts first.
     */
    reset: (signal: AbortSignal) => Promise<void>;
    /** Keeps an exchange for the owner's next turns until one reads it, or `reset` discards it. */
    aside: (exchange: Aside) => void;
};

// The most asides kept for one owner: the oldest go first.
const maxAsides = 10;

/** The conversations of the house, by device or all in one. */
export type BrainConversations = {
    forDevice: (device: string) => BrainConversation;
    /** Resolves once every turn has released its conversation. */
    idle: () => Promise<void>;
};

/**
 * Hands each device its conversation, or one shared conversation with scope `house`. Turns of one
 * conversation never overlap, so a resume always sees the transcript of the turn before it.
 */
export const brainConversations = (
    options: { store: ConversationStore; scope: "device" | "house" },
): BrainConversations => {
    const lock = ownerLock();
    // Asides belong to the conversation they were made in, so an idle timeout drops them.
    const asides = new Map<string, { conversation: string; exchanges: readonly Aside[] }>();

    return {
        forDevice: (device) => {
            const owner = options.scope === "house" ? "house" : `device:${device}`;

            return {
                begin: async (signal) => {
                    const release = await lock.acquire(owner, signal);

                    try {
                        const { id, resumes } = options.store.current(owner);
                        const { sessionStore } = options.store;
                        const kept = asides.get(owner);
                        const taken = kept?.conversation === id ? kept.exchanges : [];

                        return {
                            session: resumes ? { sessionStore, resume: id } : {
                                sessionStore,
                                sessionId: id,
                            },
                            asides: taken,
                            // Asides made during this turn stay for the next one.
                            asidesRead: () => {
                                const now = asides.get(owner);
                                if (now?.conversation !== id) return;

                                const rest = now.exchanges.filter((e) => !taken.includes(e));

                                if (rest.length === 0) asides.delete(owner);
                                else asides.set(owner, { conversation: id, exchanges: rest });
                            },
                            release,
                        };
                    } catch (error) {
                        release();

                        throw error;
                    }
                },

                reset: async (signal) => {
                    const release = await lock.acquire(owner, signal);

                    try {
                        // The lock can be handed over in the same tick the turn is cancelled.
                        signal.throwIfAborted();
                        options.store.startNew(owner);
                        asides.delete(owner);
                    } finally {
                        release();
                    }
                },

                aside: (exchange) => {
                    const { id } = options.store.current(owner);
                    const kept = asides.get(owner);
                    const earlier = kept?.conversation === id ? kept.exchanges : [];

                    asides.set(owner, {
                        conversation: id,
                        exchanges: [...earlier, exchange].slice(-maxAsides),
                    });
                },
            };
        },

        idle: () => lock.idle(),
    };
};
