import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { ConversationStore } from "../store/conversations.ts";
import { ownerLock } from "./owner_lock.ts";

/** The SDK options that tie a query to a stored conversation. */
export type SessionOptions = Pick<
    Options,
    "sessionStore" | "sessionId" | "resume" | "persistSession"
>;

/** A conversation held by one turn, until `release`. */
export type HeldConversation = { session: SessionOptions; release: () => void };

/** How a brain turn gets its conversation. */
export type BrainConversation = {
    /**
     * Waits for the owner's earlier turns to end, then picks the conversation to continue. Rejects
     * with `signal.reason` if `signal` aborts first. The caller releases when its turn has ended.
     */
    begin: (signal: AbortSignal) => Promise<HeldConversation>;
};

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

    return {
        forDevice: (device) => {
            const owner = options.scope === "house" ? "house" : `device:${device}`;

            return {
                begin: async (signal) => {
                    const release = await lock.acquire(owner, signal);

                    try {
                        const { id, resumes } = options.store.current(owner);
                        const { sessionStore } = options.store;

                        return {
                            session: resumes ? { sessionStore, resume: id } : {
                                sessionStore,
                                sessionId: id,
                            },
                            release,
                        };
                    } catch (error) {
                        release();

                        throw error;
                    }
                },
            };
        },

        idle: () => lock.idle(),
    };
};
