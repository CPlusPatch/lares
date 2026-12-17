import { assertEquals } from "@std/assert";
import { inLanguage } from "./language.ts";

const lines = { en: "Hello", fr: "Bonjour" };

Deno.test("a line comes in its language, or in English when there is none", () => {
    assertEquals(inLanguage(lines, "fr"), "Bonjour");
    assertEquals(inLanguage(lines, "en"), "Hello");
    assertEquals(inLanguage(lines, "de"), "Hello");
    assertEquals(inLanguage(lines, "toString"), "Hello");
});
