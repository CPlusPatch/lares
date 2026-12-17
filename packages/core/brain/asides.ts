import type { Aside } from "./conversations.ts";

/** `prompt`, after a note of the requests Home Assistant answered itself, if there were any. */
export const withAsides = (prompt: string, asides: readonly Aside[]): string => {
    if (asides.length === 0) return prompt;

    const exchanges = asides.map(({ user, reply }) => `User: ${user}\nHome Assistant: ${reply}`);

    return [
        "Since your last reply, Home Assistant answered these requests itself:",
        ...exchanges,
        "",
        prompt,
    ].join("\n");
};
