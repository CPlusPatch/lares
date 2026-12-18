import { formatTime } from "../tools/time.ts";

/** `prompt`, after a line with the date and time in `timeZone`. */
export const withTime = (prompt: string, now: Date, timeZone: string): string =>
    `It's ${formatTime(now, timeZone)} (${timeZone}).\n\n${prompt}`;
