import {
    configure,
    getAnsiColorFormatter,
    getConsoleSink,
    getTextFormatter,
    jsonLinesFormatter,
    type LogLevel,
} from "@logtape/logtape";

type Inspect = (value: unknown, options?: { colors?: boolean }) => string;

// Strips only the outer quotes, so the colour and inspect's escaping of control characters stay.
// deno-lint-ignore no-control-regex -- matches the ANSI colour codes around the quotes
const quoted = /^(\x1b\[\d+m)?(["'`])([\s\S]*)\2(\x1b\[\d+m)?$/;

/** Renders a value as `inspect` does, but a string without its quotes. */
export const renderValue = (value: unknown, inspect: Inspect, colors: boolean): string => {
    const text = inspect(value, { colors });

    return typeof value === "string" ? text.replace(quoted, "$1$3$4") : text;
};

// Logs go to stderr so a command's output on stdout can be piped.
const toStderr: Record<LogLevel, "error"> = {
    trace: "error",
    debug: "error",
    info: "error",
    warning: "error",
    error: "error",
    fatal: "error",
};

/** Sets up logging to stderr: `pretty` in a terminal by default, else `json` lines. */
export const setUpLogging = async (
    settings: { readonly level: LogLevel; readonly format?: "pretty" | "json" },
): Promise<void> => {
    const format = settings.format ?? (Deno.stderr.isTerminal() ? "pretty" : "json");
    const formatter = format === "json"
        ? jsonLinesFormatter
        : Deno.noColor
        ? getTextFormatter({ value: (value, inspect) => renderValue(value, inspect, false) })
        : getAnsiColorFormatter({ value: (value, inspect) => renderValue(value, inspect, true) });

    await configure({
        reset: true,
        sinks: { console: getConsoleSink({ formatter, levelMap: toStderr }) },
        loggers: [
            { category: ["lares"], lowestLevel: settings.level, sinks: ["console"] },
            { category: ["logtape", "meta"], lowestLevel: "warning", sinks: ["console"] },
        ],
    });
};
