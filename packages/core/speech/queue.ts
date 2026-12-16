/** A queue read as an AsyncIterable, which `push` can keep filling after the reader stops. */
export type PushQueue<T> = {
    iterable: AsyncIterable<T>;
    /** Adds an item. Does nothing once the queue has ended or stopped. */
    push: (item: T) => void;
    /** Ends the queue: the reader gets the items already pushed, then finishes. */
    end: () => void;
    /** Drops the items not yet read and finishes the reader. */
    stop: () => void;
};

/** A push queue: items go to one reader, in order. The reader's `return()` stops the queue. */
export const pushQueue = <T>(): PushQueue<T> => {
    const items: T[] = [];
    let wake: (() => void) | undefined;
    let ended = false;
    let stopped = false;

    const notify = (): void => {
        wake?.();
        wake = undefined;
    };

    const stop = (): void => {
        stopped = true;
        items.length = 0;
        notify();
    };

    const iterable: AsyncIterable<T> = {
        [Symbol.asyncIterator]: () => ({
            next: async () => {
                for (;;) {
                    if (items.length > 0) return { done: false, value: items.shift() as T };
                    if (ended || stopped) return { done: true, value: undefined };

                    await new Promise<void>((resolve) => wake = resolve);
                }
            },
            return: () => {
                stop();

                return Promise.resolve({ done: true, value: undefined });
            },
        }),
    };

    return {
        iterable,
        push: (item) => {
            if (ended || stopped) return;

            items.push(item);
            notify();
        },
        end: () => {
            ended = true;
            notify();
        },
        stop,
    };
};
