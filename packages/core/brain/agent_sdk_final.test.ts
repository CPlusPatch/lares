import type { HookInput } from "@anthropic-ai/claude-agent-sdk";
import { assertEquals } from "@std/assert";
import { memoryAudit } from "../tools/audit.ts";
import { calculatorTool } from "../tools/calculator.ts";
import { endConversationTool } from "../tools/end_conversation.ts";
import { toolGateway } from "../tools/gateway.ts";
import { agentSdkBrain } from "./agent_sdk.ts";
import { type Call, result, scriptedSdk, text } from "./test_sdk.ts";

/** Runs a turn that says `reply`, and returns its hooks for the time after a tool. */
const hooksAfter = async (reply: string) => {
    const gateway = toolGateway({
        sources: [[calculatorTool(), endConversationTool(() => {})]],
        audit: memoryAudit(),
        confirm: () => Promise.resolve(false),
    });
    const { sdk, calls } = scriptedSdk({
        start: (_call: Call, queue) => {
            queue.push(text(reply));
            queue.push(result("success"));
            queue.end();
        },
    });
    const { signal } = new AbortController();

    for await (
        const _ of agentSdkBrain({ gateway, sdk }).stream({
            turn_id: "t1",
            prompt: "thanks",
            tier: "fast",
            signal,
        })
    );

    const matchers = calls[0].options?.hooks?.PostToolUse ?? [];
    const outputs = await Promise.all(
        matchers.flatMap((m) => m.hooks).map((hook) => hook({} as HookInput, "u1", { signal })),
    );

    return { tools: matchers.map((m) => m.matcher), outputs };
};

Deno.test("only a final tool ends the turn, once something has been said", async () => {
    const { tools, outputs } = await hooksAfter("Of course.");

    assertEquals(tools, ["mcp__lares__end_conversation"]);
    assertEquals(outputs, [{ continue: false }]);
});

Deno.test("a final tool doesn't end a turn in which nothing has been said", async () => {
    const { outputs } = await hooksAfter("\n");

    assertEquals(outputs, [{ continue: true }]);
});
