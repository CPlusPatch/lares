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
    const time = latency.transcript === undefined ? "-" : `${latency.transcript} ms`;
    const lines = [`${problem ? "FAIL" : "ok  "}  ${name}  ${time}`];

    if (result.errors > 0) {
        lines.push(`      expected: ${result.expected}`, `      heard:    ${result.heard}`);
    }
    if (problem) lines.push(`      ${problem}`);

    return lines;
};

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

    return {
        text: lines.join("\n") + "\n",
        passed: wer <= maxWer && results.every((result) => !result.problem),
    };
};
