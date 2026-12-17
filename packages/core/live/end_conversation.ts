/**
 * Live tests of when the brain ends a conversation, with the prompt for spoken replies.
 * @module
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { agentSdkBrain } from "../brain/agent_sdk.ts";
import { brainConversations } from "../brain/conversations.ts";
import { systemPrompt } from "../brain/system_prompt.ts";
import { conversationStore } from "../store/conversations.ts";
import { openDatabase } from "../store/db.ts";
import { memoryAudit } from "../tools/audit.ts";
import { endConversationTool } from "../tools/end_conversation.ts";
import { toolGateway } from "../tools/gateway.ts";
import { liveTest } from "./live.ts";

type Reply = { text: string; ended: boolean };

/** Says `prompts` in one conversation, and returns the reply to each. */
const converse = async (prompts: readonly string[], signal: AbortSignal): Promise<Reply[]> => {
    using db = openDatabase(":memory:");
    const ended = new Set<string>();
    const brain = agentSdkBrain({
        gateway: toolGateway({
            sources: [[endConversationTool((turn_id) => ended.add(turn_id))]],
            audit: memoryAudit(),
            confirm: () => Promise.resolve(false),
        }),
        systemPrompt: () =>
            systemPrompt({ name: "Lares", languages: ["en"], speaks: true, notes: [] }),
        conversation: brainConversations({
            store: conversationStore(db, { idleMs: 60_000 }),
            scope: "house",
        }).forDevice("desk"),
    });
    const replies: Reply[] = [];

    for (const prompt of prompts) {
        const turn_id = crypto.randomUUID();
        let text = "";

        for await (const delta of brain.stream({ turn_id, prompt, tier: "fast", signal })) {
            text += delta;
        }

        replies.push({ text: text.trim(), ended: ended.has(turn_id) });
    }

    return replies;
};

const question = "How long do I boil an egg?";

for (const prompt of ["Thanks, that's all.", "Awesome.", "Never mind.", "Good night."]) {
    liveTest(`"${prompt}" gets a short reply and ends the conversation`, async (signal) => {
        const [answer, goodbye] = await converse([question, prompt], signal);

        assertEquals(answer.ended, false);
        assertEquals(goodbye.ended, true);
        assert(goodbye.text !== "", "the reply is empty");
        assert(!goodbye.text.includes("\n"), `said twice: ${goodbye.text}`);
    });
}

liveTest("thanks with another question doesn't end the conversation", async (signal) => {
    const replies = await converse([question, "Great, thanks. And a soft one?"], signal);

    assertEquals(replies.map((reply) => reply.ended), [false, false]);
});

liveTest("the conversation still knows its earlier turns after it was ended", async (signal) => {
    const replies = await converse(
        ["My cat is called Biscuit.", "Thanks, that's all.", "What is my cat called?"],
        signal,
    );

    assertEquals(replies[1].ended, true);
    assertEquals(replies[2].ended, false);
    assertStringIncludes(replies[2].text, "Biscuit");
});
