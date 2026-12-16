import { assert, assertEquals } from "@std/assert";
import { acknowledgements } from "./acknowledgement.ts";

Deno.test("a line never repeats the one before, whatever the random numbers are", () => {
    for (const value of [0, 0.5, 0.999]) {
        const next = acknowledgements(() => value);
        let last = next();

        for (let i = 0; i < 20; i++) {
            const line = next();

            assert(line !== last, `${line} repeated`);
            last = line;
        }
    }
});

Deno.test("every line can be reached", () => {
    const next = acknowledgements();
    const seen = new Set<string>();

    for (let i = 0; i < 500; i++) seen.add(next());

    assertEquals(seen.size, 5);
});
