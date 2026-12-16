import { assertEquals } from "@std/assert";
import { levenshtein, normalise } from "./words.ts";

Deno.test("a word is lowercased and loses its accents and outer punctuation", () => {
    assertEquals(normalise("“Café?”"), "cafe");
    assertEquals(normalise("don't"), "don't");
    assertEquals(normalise("..."), "");
});

Deno.test("the edit distance counts characters in strings and items in arrays", () => {
    assertEquals(levenshtein("kitten", "sitting"), 3);
    assertEquals(levenshtein("", "abc"), 3);
    assertEquals(levenshtein(["what", "time"], ["what", "is", "time"]), 1);
    assertEquals(levenshtein(["a", "b"], ["a", "b"]), 0);
});
