import type { CaseResult, Latency } from "./play.ts";

/** The report text, and whether the replay passed. */
export type Report = { text: string; passed: boolean };

const median = (values: number[]): number | undefined => {
    const sorted = values.toSorted((a, b) => a - b);
    const middle = sorted.length >> 1;

    if (sorted.length === 0) return undefined;

    return sorted.length % 2 === 1
        ? sorted[middle]
        : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
};

const percent = (rate: number): string => `${(rate * 100).toFixed(1)}%`;

const caseLines = (result: CaseResult): string[] => {
    const { name, latency, problem } = result;
    const time = [latency.transcript, latency.reply, latency.audio]
        .map((ms) => ms === undefined ? "-" : `${ms}`).join(" / ");
    const lines = [`${problem ? "FAIL" : "ok  "}  ${name}  ${time} ms`];

    if (result.errors > 0) {
        lines.push(`      expected: ${result.expected}`, `      heard:    ${result.heard}`);
    }
    if (problem) lines.push(`      ${problem}`);

    return lines;
};

/** The time to the first audio that a reply should stay within. */
export const latencyBudgetMs = 1500;

/** Formats the results of a corpus. It passes when the WER is within `maxWer` and no case has a problem. */
export const formatReport = (results: readonly CaseResult[], maxWer: number): Report => {
    const errors = results.reduce((sum, result) => sum + result.errors, 0);
    const words = results.reduce((sum, result) => sum + result.words, 0);
    const wer = words > 0 ? errors / words : errors === 0 ? 0 : 1;
    const right = results.filter((result) => result.actionsRight).length;
    const stages: [string, keyof Latency][] = [
        ["transcript", "transcript"],
        ["first reply", "reply"],
        ["first audio", "audio"],
        ["first reply audio", "replyAudio"],
    ];
    const medians = stages.flatMap(([label, stage]) => {
        const value = median(results.flatMap((result) => result.latency[stage] ?? []));

        return value === undefined ? [] : [`${label} ${value} ms`];
    });
    const lines = [
        ...results.flatMap(caseLines),
        "",
        `WER ${percent(wer)} (max ${percent(maxWer)})`,
        `Correct actions ${right}/${results.length}`,
    ];

    if (medians.length > 0) lines.push(`Median ${medians.join(", ")}`);

    const firstAudio = median(results.flatMap((result) => result.latency.audio ?? []));

    if (firstAudio !== undefined) {
        const verdict = firstAudio <= latencyBudgetMs ? "within" : "over";

        lines.push(
            `First audio median ${firstAudio} ms: ${verdict} the ${latencyBudgetMs} ms budget`,
        );
    }

    return {
        text: lines.join("\n") + "\n",
        passed: wer <= maxWer && results.every((result) => !result.problem),
    };
};
