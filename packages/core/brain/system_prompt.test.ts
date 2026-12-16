import { assert, assertStringIncludes } from "@std/assert";
import { systemPrompt } from "./system_prompt.ts";

Deno.test("the system prompt has the configured name", () => {
    assertStringIncludes(systemPrompt({ name: "Jeeves", speaks: false }), "You are Jeeves,");
});

Deno.test("only a spoken reply gets the rules for speech", () => {
    const typed = systemPrompt({ name: "Lares", speaks: false });
    const spoken = systemPrompt({ name: "Lares", speaks: true });

    assert(!typed.includes("text-to-speech"));
    assertStringIncludes(spoken, "text-to-speech");
    assert(spoken.startsWith(typed));
});
