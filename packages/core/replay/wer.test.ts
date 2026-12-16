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

Deno.test("nothing expected has no words, so anything heard is an error", () => {
    assertEquals(wordErrors("", ""), { errors: 0, words: 0 });
    assertEquals(wordErrors("", "hello there"), { errors: 2, words: 0 });
    assertEquals(wordErrors("hello", ""), { errors: 1, words: 1 });
});
