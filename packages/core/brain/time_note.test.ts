import { assertEquals, assertThrows } from "@std/assert";
import { withTime } from "./time_note.ts";

const now = new Date("2026-12-18T12:01:00Z");

Deno.test("the prompt follows a line with the date and time in the time zone", () => {
    assertEquals(
        withTime("What is up?", now, "Europe/Paris"),
        "It's Friday, 18 December 2026 at 13:01 (Europe/Paris).\n\nWhat is up?",
    );
});

Deno.test("the date can differ with the time zone", () => {
    assertEquals(
        withTime("p", now, "Pacific/Auckland"),
        "It's Saturday, 19 December 2026 at 01:01 (Pacific/Auckland).\n\np",
    );
});

Deno.test("an unknown time zone throws", () => {
    assertThrows(() => withTime("p", now, "Nowhere/Land"), Error, "Unknown time zone");
});
