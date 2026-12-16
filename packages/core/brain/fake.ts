import type { Brain, BrainTurn } from "./brain.ts";

/** Resolves after `ms`, or rejects with the reason once `signal` is aborted. */
const wait = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
        signal.throwIfAborted();
        const done = () => {
            signal.removeEventListener("abort", aborted);
            resolve();
        };
        const timer = setTimeout(done, ms);
        const aborted = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        signal.addEventListener("abort", aborted, { once: true });
    });

/** A brain that yields the deltas `reply` returns, with `delayMs` between them, for tests. */
export const fakeBrain = (
    reply: (turn: BrainTurn) => readonly string[],
    options: { readonly delayMs?: number } = {},
): Brain => ({
    stream: async function* (turn) {
        turn.signal.throwIfAborted();

        for (const [index, delta] of reply(turn).entries()) {
            if (index > 0 && options.delayMs) await wait(options.delayMs, turn.signal);
            turn.signal.throwIfAborted();

            yield delta;
        }

        turn.signal.throwIfAborted();
    },
});
