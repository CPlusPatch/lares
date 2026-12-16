const encoder = new TextEncoder();

/** Writes `text` to stdout. This is CLI output, so it bypasses the logger. */
export const print = (text: string): void => {
    Deno.stdout.writeSync(encoder.encode(text));
};

/** Dims `text` with an ANSI escape, unless colour is off. */
export const dim = (text: string): string => Deno.noColor ? text : `\x1b[2m${text}\x1b[22m`;

/** Writes `error: <message>` to stderr. */
export const printError = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);

    Deno.stderr.writeSync(encoder.encode(`error: ${message}\n`));
};
