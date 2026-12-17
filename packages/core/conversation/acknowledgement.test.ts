import { assert, assertEquals } from "@std/assert";
import { acknowledgements } from "./acknowledgement.ts";

const seenIn = (language: string): Set<string> => {
    const next = acknowledgements();
    const seen = new Set<string>();

    for (let i = 0; i < 500; i++) seen.add(next(language));

    return seen;
};

Deno.test("a line never repeats the one before, whatever the random numbers are", () => {
    for (const language of ["en", "fr", "de"]) {
        for (const value of [0, 0.5, 0.999]) {
            const next = acknowledgements(() => value);
            let last = next(language);

            for (let i = 0; i < 20; i++) {
                const line = next(language);

                assert(line !== last, `${line} repeated`);
                last = line;
            }
        }
    }
});

Deno.test("every line can be reached", () => {
    assertEquals(seenIn("en").size, 5);
    assertEquals(seenIn("fr").size, 5);
});

Deno.test("lines come in the turn's language, and in English for any other", () => {
    assert(seenIn("fr").has("Un instant."));
    assert(!seenIn("fr").has("One moment."));
    assertEquals(seenIn("de"), seenIn("en"));
});

Deno.test("a line doesn't repeat when the language changes to one with the same lines", () => {
    const next = acknowledgements(() => 0);

    assertEquals(next("en"), "One moment.");
    assertEquals(next("de"), "Let me look into that.");
});
