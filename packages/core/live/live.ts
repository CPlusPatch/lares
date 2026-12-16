/**
 * Helpers for the live tests, which run the real Agent SDK brain on the network and the Claude Code
 * login. Run them with `deno task test:live`.
 * @module
 */

/** How long a live test may take before its signal aborts. */
export const timeoutMs = 60_000;

/** How many times each live test is registered, from `LARES_LIVE_RUNS`. */
const parseRuns = (value: string | undefined): number => {
    if (value === undefined || value === "") return 1;

    if (!/^[1-9]\d*$/.test(value)) {
        throw new Error(`LARES_LIVE_RUNS must be a positive integer, got "${value}"`);
    }

    return Number(value);
};

const runs = parseRuns(Deno.env.get("LARES_LIVE_RUNS"));

/**
 * Registers a test `LARES_LIVE_RUNS` times, naming each run "(run i/n)" when there is more than
 * one. `fn` gets a signal that aborts after `timeoutMs`.
 */
export const liveTest = (name: string, fn: (signal: AbortSignal) => Promise<void>): void => {
    for (let run = 1; run <= runs; run++) {
        Deno.test(runs > 1 ? `${name} (run ${run}/${runs})` : name, async () => {
            await fn(AbortSignal.timeout(timeoutMs));
        });
    }
};
