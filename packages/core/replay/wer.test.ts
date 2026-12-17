import { assertEquals } from "@std/assert";
import { wordErrors } from "./wer.ts";

Deno.test("identical words have no errors, whatever the case and punctuation", () => {
    assertEquals(wordErrors("What time is it?", "what TIME, is it"), { errors: 0, words: 4 });
});

Deno.test("a substitution, an insertion and a deletion each count one error", () => {
    assertEquals(wordErrors("turn on the light", "turn off the light").errors, 1);
    assertEquals(wordErrors("turn on the light", "turn on the big light").errors, 1);
    assertEquals(wordErrors("turn on the light", "turn the light").errors, 1);
});

Deno.test("words made only of punctuation are dropped", () => {
    assertEquals(wordErrors("hello - world", "hello world"), { errors: 0, words: 2 });
});

Deno.test("a hyphen separates words like a space does", () => {
    assertEquals(wordErrors("twenty-three", "twenty three"), { errors: 0, words: 2 });
});

Deno.test("the closest of the accepted texts counts", () => {
    const also = ["seventeen times two"];

    assertEquals(wordErrors("17 x 2", "seventeen times two", also), { errors: 0, words: 3 });
    assertEquals(wordErrors("17 x 2", "17 x 3", also), { errors: 1, words: 3 });
});

Deno.test("nothing expected has no words, so anything heard is an error", () => {
    assertEquals(wordErrors("", ""), { errors: 0, words: 0 });
    assertEquals(wordErrors("", "hello there"), { errors: 2, words: 0 });
    assertEquals(wordErrors("hello", ""), { errors: 1, words: 1 });
});
