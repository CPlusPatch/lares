import { z } from "zod";
import { defineTool, type Tool } from "./tool.ts";

/** `date` as a full date and short time in `timeZone`. Throws on an unknown time zone. */
export const formatTime = (date: Date, timeZone: string): string => {
    try {
        return new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeStyle: "short", timeZone })
            .format(date);
    } catch {
        throw new Error(`Unknown time zone: ${timeZone}`);
    }
};

/** The current date and time, in the given or the local time zone. */
export const timeTool = (options: { now?: () => Date; timeZone?: string } = {}): Tool => {
    const now = options.now ?? (() => new Date());

    return defineTool({
        name: "time",
        description:
            "Gives the current date and time in another time zone, an IANA name such as Asia/Tokyo. The local date and time are at the start of every request.",
        effect_class: "read",
        timeout_ms: 1000,
        input: z.strictObject({
            time_zone: z.string().optional().describe(
                "IANA time zone name. Defaults to the local time zone.",
            ),
        }),
        run: (input) => {
            const timeZone = input.time_zone ?? options.timeZone ??
                Intl.DateTimeFormat().resolvedOptions().timeZone;
            const date = now();

            return Promise.resolve(
                `${formatTime(date, timeZone)} (${timeZone})\n${date.toISOString()}`,
            );
        },
    });
};
