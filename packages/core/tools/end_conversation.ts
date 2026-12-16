import { z } from "zod";
import { defineTool, type Tool } from "./tool.ts";

/** Lets the brain end the conversation once this reply is over. `end` gets the turn's id. */
export const endConversationTool = (end: (turn_id: string) => void): Tool =>
    defineTool({
        name: "end_conversation",
        description:
            "Stops listening for a follow-up once this reply is over. Call it when the user is finished: they say goodbye, thank you, that's all, never mind, or just acknowledge your answer.",
        effect_class: "read",
        timeout_ms: 1000,
        final: true,
        input: z.strictObject({}),
        run: (_input, { turn_id }) => {
            end(turn_id);

            return Promise.resolve(
                'The conversation ends after this reply. Say a few words, such as "Of course."',
            );
        },
    });
