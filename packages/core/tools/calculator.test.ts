import { assert, assertEquals, assertRejects } from "@std/assert";
import { calculatorTool } from "./calculator.ts";

const ctx = { signal: new AbortController().signal, turn_id: "t1" };
const calc = calculatorTool();
const run = (expression: string) => calc.run({ expression }, ctx);
const rejects = (expression: string) => assertRejects(() => Promise.try(() => run(expression)));

Deno.test("calculator does arithmetic", async () => {
    assertEquals(await run("(3 + 4) * 2^3"), "56");
    assertEquals(await run("sqrt(16)"), "4");
    assertEquals(await run("round(pi, 2)"), "3.14");
    assertEquals(await run("5!"), "120");
    assertEquals(await run("max(1, 7, 3)"), "7");
});

Deno.test("calculator converts units", async () => {
    const text = await run("5 km to mi");

    assert(text.startsWith("3.10"));
    assert(text.includes("mi"));
    assertEquals(await run("20 degC to degF"), "68 degF");
    assertEquals(await run("3 ft + 2 in to cm"), "96.52 cm");
});

Deno.test("calculator throws on a syntax error", async () => {
    await rejects("2 +");
});

Deno.test("calculator rejects anything outside the allowlist", async () => {
    const expressions = [
        "zeros(100000, 100000)",
        "ones(1e5, 1e5)",
        "range(1, 1e9)",
        "1:1e9",
        "[1, 2, 3]",
        "f(x) = x",
        "x = 5",
        "a = 1; a",
        'config({number: "BigNumber"})',
        "import({}, {})",
        'evaluate("1")',
        'parse("1")',
        'typed("number", 1)',
        "combinations(1e9, 5e8)",
        "random()",
        "sqrt.length",
        "{a: 1}",
        "sum(zeros)",
        "f(1)(2)",
    ];

    for (const expression of expressions) {
        await assertRejects(
            () => Promise.try(() => run(expression)),
            Error,
            "not supported",
            expression,
        );
    }

    assertEquals(await run("1/3"), "0.33333333333333");
});

Deno.test("calculator names the rejected function", async () => {
    await assertRejects(
        () => Promise.try(() => run("zeros(2)")),
        Error,
        "`zeros` is not supported",
    );
});

Deno.test("calculator answers a 500 character expression of allowed constructs quickly", async () => {
    const expressions = [
        "(".repeat(249) + "1" + ")".repeat(249),
        "2" + "^2".repeat(249),
        "9" + "^9".repeat(240),
        "-".repeat(499) + "1",
        "1" + "!".repeat(499),
        "sqrt(".repeat(80) + "2" + ")".repeat(80),
        "(1 km)" + "^9".repeat(80),
    ];

    for (const expression of expressions) {
        assert(expression.length <= 500);

        const start = performance.now();

        await Promise.try(() => run(expression)).catch(() => undefined);

        assert(performance.now() - start < 500, expression.slice(0, 20));
    }
});
