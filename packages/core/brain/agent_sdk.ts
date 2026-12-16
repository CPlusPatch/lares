import type {
    CanUseTool,
    createSdkMcpServer,
    query,
    SDKMessage,
    tool,
} from "@anthropic-ai/claude-agent-sdk";
import { getLogger } from "@logtape/logtape";
import type { ToolGateway } from "../tools/gateway.ts";
import { type Brain, type BrainTier, defaultModels } from "./brain.ts";

const logger = getLogger(["lares", "brain"]);

const tools = ["WebSearch", "WebFetch"];
const serverName = "lares";

/** The SDK functions the brain uses. */
export type Sdk = {
    readonly query: typeof query;
    readonly tool: typeof tool;
    readonly createSdkMcpServer: typeof createSdkMcpServer;
};

/**
 * The text deltas of the main agent in `messages`, with a blank line where it starts a tool call
 * after some text. Throws on an error result, and on abort rejects with `signal.reason`.
 */
export const textDeltas = async function* (
    messages: AsyncIterable<SDKMessage>,
    signal: AbortSignal,
): AsyncGenerator<string> {
    let textSinceBreak = false;

    try {
        signal.throwIfAborted();

        for await (const message of messages) {
            // The SDK keeps yielding buffered messages for a while after an abort.
            signal.throwIfAborted();

            if (message.type === "result" && message.subtype !== "success") {
                throw new Error(`Agent SDK turn failed: ${message.subtype}`);
            }

            if (message.type !== "stream_event" || message.parent_tool_use_id !== null) continue;

            const { event } = message;
            if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
                textSinceBreak ||= event.delta.text !== "";
                yield event.delta.text;
            } else if (
                event.type === "content_block_start" && event.content_block.type === "tool_use" &&
                textSinceBreak
            ) {
                // Keeps the sentence before a tool call apart from the one after it.
                textSinceBreak = false;
                yield "\n\n";
            }
        }

        signal.throwIfAborted();
    } catch (error) {
        if (signal.aborted) throw signal.reason;

        throw error;
    }
};

/**
 * A brain backed by the Agent SDK and the local Claude Code login. Every tool call goes through
 * `gateway`: its own tools as an in-process MCP server, and WebSearch and WebFetch by asking
 * `gateway.authorize` first.
 */
export const agentSdkBrain = (
    options: {
        readonly gateway: ToolGateway;
        readonly models?: Partial<Record<BrainTier, string>>;
        readonly systemPrompt?: string;
        readonly sdk?: Sdk;
    },
): Brain => {
    const { gateway } = options;
    const models = { ...defaultModels, ...options.models };

    return {
        stream: async function* (turn) {
            turn.signal.throwIfAborted();

            // Loaded here because the SDK reads environment variables when it is imported.
            const sdk = options.sdk ?? await import("@anthropic-ai/claude-agent-sdk");
            const context = { turn_id: turn.turn_id, signal: turn.signal };
            const server = sdk.createSdkMcpServer({
                name: serverName,
                version: "0.0.0",
                tools: gateway.tools.map((t) =>
                    sdk.tool(t.name, t.description, t.input.shape, async (args) => {
                        const result = await gateway.call(t.name, args, context);

                        return result.ok
                            ? { content: [{ type: "text", text: result.text }] }
                            : { content: [{ type: "text", text: result.error }], isError: true };
                    })
                ),
            });
            const canUseTool: CanUseTool = async (name, input, permission) => {
                const prefix = `mcp__${serverName}__`;

                // The gateway applies its policy inside `call`, so its own tools need no second check.
                if (
                    name.startsWith(prefix) && permission.mcpServer?.source === "sdk" &&
                    gateway.tools.some((t) => t.name === name.slice(prefix.length))
                ) {
                    return { behavior: "allow" };
                }
                if (!tools.includes(name)) {
                    return { behavior: "deny", message: `${name} is not available` };
                }

                try {
                    const verdict = await gateway.authorize(
                        { name, effect_class: "egress" },
                        input,
                        context,
                    );

                    return verdict.allowed
                        ? { behavior: "allow" }
                        : { behavior: "deny", message: verdict.reason };
                } catch (error) {
                    if (turn.signal.aborted) return { behavior: "deny", message: "Cancelled" };

                    logger.warn("Permission check for {tool} failed: {error}", {
                        tool: name,
                        error,
                    });

                    return { behavior: "deny", message: `The permission check for ${name} failed` };
                }
            };
            const model = models[turn.tier];
            const controller = new AbortController();
            const abort = () => controller.abort(turn.signal.reason);
            let response: ReturnType<typeof query> | undefined;
            let count = 0;
            const started = Date.now();

            logger.debug("Brain turn started on {tier} with {model}", { tier: turn.tier, model });
            turn.signal.addEventListener("abort", abort, { once: true });

            try {
                response = sdk.query({
                    prompt: turn.prompt,
                    options: {
                        abortController: controller,
                        includePartialMessages: true,
                        mcpServers: { [serverName]: server },
                        tools,
                        permissionMode: "default",
                        canUseTool,
                        // Claude Code adds the working directory and its auto memory to the context.
                        cwd: "/",
                        settings: { autoMemoryEnabled: false },
                        settingSources: [],
                        persistSession: false,
                        model,
                        systemPrompt: options.systemPrompt,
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
