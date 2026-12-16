import { printError } from "./output.ts";
import { stopSignals } from "./signals.ts";

/**
 * Runs `task` with a signal for SIGINT and SIGTERM. A failure prints `error: <message>` and exits
 * with 1, and an interrupt exits with 130, once the task has cleaned up.
 */
export const runTask = async (task: (signal: AbortSignal) => Promise<void>): Promise<void> => {
    const stop = stopSignals();
    let code = 0;

    try {
        await task(stop.signal);
    } catch (error) {
        code = stop.signal.aborted ? 130 : 1;
        if (code === 1) printError(error);
    } finally {
        stop.dispose();
    }

    if (code !== 0) Deno.exit(code);
};
