/** A lock per owner that hands it to waiters in order. */
export type OwnerLock = {
    /**
     * Resolves with a `release` function once every earlier holder of `owner` has released. Rejects
     * with `signal.reason` if `signal` aborts while waiting, and then holds nothing.
     */
    acquire: (owner: string, signal: AbortSignal) => Promise<() => void>;
    /** Resolves once every lock taken or awaited so far has been released. */
    idle: () => Promise<void>;
};

const waitFor = (previous: Promise<void>, signal: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);

        signal.addEventListener("abort", abort, { once: true });
        previous.then(() => {
            signal.removeEventListener("abort", abort);
            resolve();
        });
    });

/** A new lock, with no owner holding it. */
export const ownerLock = (): OwnerLock => {
    // Each tail settles once the last holder or waiter of that owner has released.
    const tails = new Map<string, Promise<void>>();

    return {
        acquire: async (owner, signal) => {
            signal.throwIfAborted();

            const previous = tails.get(owner) ?? Promise.resolve();
            let release = () => {};
            const mine = new Promise<void>((resolve) => release = resolve);
            const tail = previous.then(() => mine);

            tails.set(owner, tail);
            tail.then(() => {
                if (tails.get(owner) === tail) tails.delete(owner);
            });

            try {
                await waitFor(previous, signal);
            } catch (error) {
                release();

                throw error;
            }

            return release;
        },

        idle: async () => {
            while (tails.size > 0) await Promise.all(tails.values());
        },
    };
};
