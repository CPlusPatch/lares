/** How deep a brain should think: `fast` for quick replies, `deep` for hard ones. */
export type BrainTier = "fast" | "deep";

/** One turn for a brain to answer. */
export type BrainTurn = {
    readonly turn_id: string;
    readonly prompt: string;
    readonly tier: BrainTier;
    readonly signal: AbortSignal;
};

/**
 * Something that answers a turn. `stream` yields text deltas. Once `turn.signal` is aborted it
 * yields no more and rejects with `turn.signal.reason`, before any work if already aborted.
 */
export type Brain = { readonly stream: (turn: BrainTurn) => AsyncIterable<string> };
