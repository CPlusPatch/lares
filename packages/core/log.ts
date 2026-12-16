import {
    configure,
    getAnsiColorFormatter,
    getConsoleSink,
    getTextFormatter,
    jsonLinesFormatter,
    type LogLevel,
} from "@logtape/logtape";

/** Sets up logging to the console: `pretty` in a terminal by default, else `json` lines. */
export const setUpLogging = async (
    settings: { readonly level: LogLevel; readonly format?: "pretty" | "json" },
): Promise<void> => {
    const format = settings.format ?? (Deno.stdout.isTerminal() ? "pretty" : "json");
    const formatter = format === "json"
        ? jsonLinesFormatter
        : Deno.noColor
        ? getTextFormatter()
        : getAnsiColorFormatter();

    await configure({
        reset: true,
        sinks: { console: getConsoleSink({ formatter }) },
        loggers: [
            { category: ["lares"], lowestLevel: settings.level, sinks: ["console"] },
            { category: ["logtape", "meta"], lowestLevel: "warning", sinks: ["console"] },
        ],
    });
};
