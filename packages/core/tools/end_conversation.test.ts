import { assertEquals } from "@std/assert";
import { endConversationTool } from "./end_conversation.ts";

Deno.test("end_conversation reports the turn it was called in", async () => {
    const ended: string[] = [];
    const tool = endConversationTool((turn_id) => ended.push(turn_id));

    const text = await tool.run({}, { signal: new AbortController().signal, turn_id: "t1" });

    assertEquals(ended, ["t1"]);
    assertEquals(text.startsWith("The conversation ends after this reply."), true);
});
