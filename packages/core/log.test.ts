import { assertEquals } from "@std/assert";
import { renderValue } from "./log.ts";

const inspect = (value: unknown, options?: { colors?: boolean }): string =>
    Deno.inspect(value, options);

Deno.test("a string renders without quotes, keeping its colour", () => {
    assertEquals(renderValue("127.0.0.1", inspect, false), "127.0.0.1");
    assertEquals(renderValue("127.0.0.1", inspect, true), "\x1b[32m127.0.0.1\x1b[39m");
});

Deno.test("a string keeps inspect's escaping of control characters and inner quotes", () => {
    assertEquals(renderValue("a\nb", inspect, false), "a\\nb");
    assertEquals(renderValue(`say "hi"`, inspect, false), `say "hi"`);
});

Deno.test("values other than strings render as inspect does", () => {
    assertEquals(renderValue(7770, inspect, true), Deno.inspect(7770, { colors: true }));
    assertEquals(renderValue({ a: "b" }, inspect, false), `{ a: "b" }`);
});
