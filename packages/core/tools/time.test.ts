import { assertEquals, assertRejects } from "@std/assert";
import { timeTool } from "./time.ts";

const ctx = { signal: new AbortController().signal, turn_id: "t1" };
const now = () => new Date("2026-12-16T13:05:00Z");

Deno.test("time formats the instant in the default zone", async () => {
    const tool = timeTool({ now, timeZone: "Europe/Paris" });

    assertEquals(
        await tool.run({}, ctx),
        "Wednesday, 16 December 2026 at 14:05 (Europe/Paris)\n2026-12-16T13:05:00.000Z",
    );
});

Deno.test("time_zone input overrides the default zone", async () => {
    const tool = timeTool({ now, timeZone: "Europe/Paris" });
    const text = await tool.run({ time_zone: "Asia/Tokyo" }, ctx);

    assertEquals(text.split("\n")[0], "Wednesday, 16 December 2026 at 22:05 (Asia/Tokyo)");
});

Deno.test("an invalid time zone throws", async () => {
    await assertRejects(
        () => Promise.try(() => timeTool({ now }).run({ time_zone: "Mars/Base" }, ctx)),
        Error,
        "Mars/Base",
    );
});
