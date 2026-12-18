import { assertEquals, assertStringIncludes } from "@std/assert";
import type { CaseResult } from "./play.ts";
import { formatReport, latencyBudgetMs } from "./report.ts";

const result = (overrides: Partial<CaseResult> = {}): CaseResult => ({
    name: "time.wav",
    expected: "what time is it",
    heard: "what time is it",
    errors: 0,
    words: 4,
    actionsRight: true,
    latency: { transcript: 100, reply: 300 },
    ...overrides,
});

Deno.test("a clean replay passes and shows one line per case and a summary", () => {
    const report = formatReport(
        [result(), result({ name: "b.wav", latency: { transcript: 200 } })],
        0.05,
    );

    assertEquals(report.passed, true);
    assertEquals(
        report.text,
        [
            "ok    time.wav  100 / 300 / - ms",
            "ok    b.wav  200 / - / - ms",
            "",
            "WER 0.0% (max 5.0%)",
            "Correct actions 2/2",
            "Median transcript 150 ms, first reply 300 ms",
            "",
        ].join("\n"),
    );
});

Deno.test("differing words are shown, and a WER over the maximum fails", () => {
    const report = formatReport([result({ heard: "what time it", errors: 1 })], 0.1);

    assertEquals(report.passed, false);
    assertStringIncludes(report.text, "ok    time.wav");
    assertStringIncludes(report.text, "expected: what time is it");
    assertStringIncludes(report.text, "heard:    what time it");
    assertStringIncludes(report.text, "WER 25.0% (max 10.0%)");
});

Deno.test("a WER within the maximum passes", () => {
    assertEquals(formatReport([result({ errors: 1 })], 0.25).passed, true);
});

Deno.test("a case with a problem fails the replay even when the words are right", () => {
    const report = formatReport([
        result({ problem: "timed out after 60 s", actionsRight: false, latency: {} }),
    ], 1);

    assertEquals(report.passed, false);
    assertStringIncludes(report.text, "FAIL  time.wav  - / - / - ms");
    assertStringIncludes(report.text, "      timed out after 60 s");
    assertStringIncludes(report.text, "Correct actions 0/1");
    assertEquals(report.text.includes("Median"), false);
});

Deno.test("nothing expected and nothing heard is a WER of 0, and anything heard is 100%", () => {
    const empty = { expected: "", heard: "", words: 0 };

    assertStringIncludes(formatReport([result(empty)], 0).text, "WER 0.0%");
    assertStringIncludes(
        formatReport([result({ ...empty, heard: "x", errors: 1 })], 1).text,
        "WER 100.0%",
    );
});

Deno.test("the median of an even number of values is their mean, and audio is included", () => {
    const report = formatReport(
        [result({ latency: { audio: 10 } }), result({ latency: { audio: 21 } })],
        1,
    );

    assertStringIncludes(report.text, "Median first audio 16 ms");
});

Deno.test("the median of the first audio is judged against the budget, without changing the verdict", () => {
    const at = (audio: number) => formatReport([result({ latency: { audio } })], 1);

    assertEquals(latencyBudgetMs, 1500);
    assertStringIncludes(at(1420).text, "First audio median 1420 ms: within the 1500 ms budget\n");
    assertStringIncludes(at(1500).text, "within the 1500 ms budget");
    assertStringIncludes(at(1501).text, "First audio median 1501 ms: over the 1500 ms budget\n");
    assertEquals(at(9000).passed, true);
    assertEquals(formatReport([result()], 1).text.includes("budget"), false);
});

Deno.test("the first reply audio has its own median", () => {
    const report = formatReport([result({ latency: { audio: 10, replyAudio: 400 } })], 1);

    assertStringIncludes(report.text, "first audio 10 ms, first reply audio 400 ms");
});
