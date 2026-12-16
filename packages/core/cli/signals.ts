/** An abort signal for the first SIGINT or SIGTERM, and a way to stop listening. */
export type StopSignals = { readonly signal: AbortSignal; readonly dispose: () => void };

/** Listens for SIGINT and SIGTERM. A second signal exits at once, skipping the graceful shutdown. */
export const stopSignals = (): StopSignals => {
    const abort = new AbortController();
    const stop = (): void => {
        if (abort.signal.aborted) Deno.exit(130);

        abort.abort();
    };

    Deno.addSignalListener("SIGINT", stop);
    Deno.addSignalListener("SIGTERM", stop);

    return {
        signal: abort.signal,
        dispose: () => {
            Deno.removeSignalListener("SIGINT", stop);
            Deno.removeSignalListener("SIGTERM", stop);
        },
    };
};
