import { assertEquals } from "@std/assert";
import { withAsides } from "./asides.ts";

Deno.test("without asides the prompt is unchanged", () => {
    assertEquals(withAsides("what time is it", []), "what time is it");
});

Deno.test("asides come before the prompt, in order", () => {
    assertEquals(
        withAsides("and the bedroom?", [
            { user: "turn off the kitchen light", reply: "Turned off the light." },
            { user: "is the door locked", reply: "The front door is locked." },
        ]),
        [
            "Since your last reply, Home Assistant answered these requests itself:",
            "User: turn off the kitchen light",
            "Home Assistant: Turned off the light.",
            "User: is the door locked",
            "Home Assistant: The front door is locked.",
            "",
            "and the bedroom?",
        ].join("\n"),
    );
});
