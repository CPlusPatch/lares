import { getLogger } from "@logtape/logtape";
import { z } from "zod";

const logger = getLogger(["lares", "home_assistant"]);

const defaultTimeoutMs = 2000;
const handledTypes = ["action_done", "query_answer"];

// Only the fields the fast path reads. HA's error responses carry `data.code` instead of an answer.
const processResponse = z.object({
    response: z.object({
        response_type: z.string(),
        speech: z.object({ plain: z.object({ speech: z.unknown() }).nullish() }).nullish(),
        data: z.object({ code: z.string().optional() }).optional(),
    }),
});

/**
 * Offers a request to Home Assistant's conversation agent. Resolves to its speech when it handled
 * the request, else to `undefined`: it passed, failed, timed out, or `signal` aborted.
 */
export type HomeAssistantConversation = (
    request: { text: string; language: string; signal: AbortSignal },
) => Promise<string | undefined>;

/** A `HomeAssistantConversation` over HA's `/api/conversation/process`, with a 2 s timeout by default. */
export const homeAssistantConversation = (
    options: { url: string; token: string; agentId: string; timeoutMs?: number },
): HomeAssistantConversation => {
    const endpoint = `${options.url.replace(/\/$/, "")}/api/conversation/process`;

    return async ({ text, language, signal }) => {
        try {
            const response = await fetch(endpoint, {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${options.token}`,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ text, language, agent_id: options.agentId }),
                signal: AbortSignal.any([
                    signal,
                    AbortSignal.timeout(options.timeoutMs ?? defaultTimeoutMs),
                ]),
            });

            if (!response.ok) {
                await response.body?.cancel();

                throw new Error(`Home Assistant answered ${response.status}`);
            }

            const { response: answer } = processResponse.parse(await response.json());
            const speech = answer.speech?.plain?.speech;

            if (
                handledTypes.includes(answer.response_type) && typeof speech === "string" && speech
            ) {
                return speech;
            }

            logger.info("Home Assistant passed ({kind} {code})", {
                kind: answer.response_type,
                code: answer.data?.code,
            });
        } catch (error) {
            if (!signal.aborted) logger.warn("Home Assistant failed: {error}", { error });
        }

        return undefined;
    };
};
