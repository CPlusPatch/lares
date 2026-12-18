/** How deep a brain should think: `fast` for quick replies, `deep` for hard ones. */
export type BrainTier = "fast" | "deep";

/** The current Haiku for quick replies and the current Opus for hard ones, until config sets them. */
export const defaultModels: Record<BrainTier, string> = {
    fast: "claude-haiku-5-5",
    deep: "claude-opus-5-5",
};

/** One turn for a brain to answer. */
export type BrainTurn = {
    readonly turn_id: string;
    readonly prompt: string;
    readonly tier: BrainTier;
    readonly signal: AbortSignal;
    /** Called each time a web tool is about to run, or another tool has run for a while. */
    readonly onSlowTool?: () => void;
};

/**
 * Something that answers a turn. `stream` yields text deltas. Once `turn.signal` is aborted it
 * yields no more and rejects with `turn.signal.reason`, before any work if already aborted.
 */
export type Brain = { readonly stream: (turn: BrainTurn) => AsyncIterable<string> };
