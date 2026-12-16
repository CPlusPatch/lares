import { z } from "zod";
import { defineTool, type Tool } from "./tool.ts";

/** The current date and time, in the given or the local time zone. */
export const timeTool = (options: { now?: () => Date; timeZone?: string } = {}): Tool => {
    const now = options.now ?? (() => new Date());

    return defineTool({
        name: "time",
        description:
            "Gives the current date and time, optionally in an IANA time zone such as Europe/Paris.",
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

            let text: string;
            try {
                text = new Intl.DateTimeFormat("en-GB", {
                    dateStyle: "full",
                    timeStyle: "short",
                    timeZone,
                }).format(date);
            } catch {
                throw new Error(`Unknown time zone: ${timeZone}`);
            }

            return Promise.resolve(`${text} (${timeZone})\n${date.toISOString()}`);
        },
    });
};
