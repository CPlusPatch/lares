import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { getLogger } from "@logtape/logtape";
import type { Brain, BrainTier } from "./brain.ts";

const logger = getLogger(["lares", "brain"]);

// The current Haiku for quick replies and the current Opus for hard ones, until config sets them.
const defaultModels: Record<BrainTier, string> = {
    fast: "claude-haiku-5-5",
    deep: "claude-opus-5-5",
};

const tools = ["WebSearch", "WebFetch"];

/**
 * The text deltas of the main agent in `messages`. Throws on an error result, and on abort
 * rejects with `signal.reason`.
 */
export const textDeltas = async function* (
    messages: AsyncIterable<SDKMessage>,
    signal: AbortSignal,
): AsyncGenerator<string> {
    try {
        signal.throwIfAborted();

        for await (const message of messages) {
            // The SDK keeps yielding buffered messages for a while after an abort.
            signal.throwIfAborted();

            if (message.type === "result" && message.subtype !== "success") {
                throw new Error(`Agent SDK turn failed: ${message.subtype}`);
            }

            if (
                message.type === "stream_event" && message.parent_tool_use_id === null &&
                message.event.type === "content_block_delta" &&
                message.event.delta.type === "text_delta"
            ) {
                yield message.event.delta.text;
            }
        }

        signal.throwIfAborted();
    } catch (error) {
        if (signal.aborted) throw signal.reason;

        throw error;
    }
};

/** A brain backed by the Agent SDK and the local Claude Code login, with web tools only. */
export const agentSdkBrain = (
    options: {
        readonly models?: Partial<Record<BrainTier, string>>;
        readonly query?: typeof query;
    } = {},
): Brain => {
    const models = { ...defaultModels, ...options.models };

    return {
        stream: async function* (turn) {
            turn.signal.throwIfAborted();

            // Loaded here because the SDK reads environment variables when it is imported.
            const run = options.query ?? (await import("@anthropic-ai/claude-agent-sdk")).query;
            const model = models[turn.tier];
            const controller = new AbortController();
            const abort = () => controller.abort(turn.signal.reason);
            let response: ReturnType<typeof query> | undefined;
            let count = 0;
            const started = Date.now();

            logger.debug("Brain turn started on {tier} with {model}", { tier: turn.tier, model });
            turn.signal.addEventListener("abort", abort, { once: true });

            try {
                response = run({
                    prompt: turn.prompt,
                    options: {
                        abortController: controller,
                        includePartialMessages: true,
                        tools,
                        allowedTools: tools,
                        permissionMode: "dontAsk",
                        settingSources: [],
                        persistSession: false,
                        model,
                    },
                });

                for await (const delta of textDeltas(response, turn.signal)) {
                    count++;
                    yield delta;
                }
            } finally {
                turn.signal.removeEventListener("abort", abort);
                response?.close();
                logger.debug("Brain turn ended after {deltas} deltas in {ms} ms", {
                    deltas: count,
                    ms: Date.now() - started,
                });
            }
        },
    };
};
