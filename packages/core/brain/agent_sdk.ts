import type {
    CanUseTool,
    createSdkMcpServer,
    HookCallback,
    query,
    SDKMessage,
    tool,
} from "@anthropic-ai/claude-agent-sdk";
import { getLogger } from "@logtape/logtape";
import type { ToolGateway } from "../tools/gateway.ts";
import { withAsides } from "./asides.ts";
import { withTime } from "./time_note.ts";
import { type Brain, type BrainTier, type BrainTurn, defaultModels } from "./brain.ts";
import type { Aside, BrainConversation, SessionOptions } from "./conversations.ts";

const logger = getLogger(["lares", "brain"]);

const tools = ["WebSearch", "WebFetch"];
const serverName = "lares";

/** The SDK functions the brain uses. */
export type Sdk = {
    readonly query: typeof query;
    readonly tool: typeof tool;
    readonly createSdkMcpServer: typeof createSdkMcpServer;
};

const interruptTimeoutMs = 2000;

/**
 * The text deltas of the main agent in `messages`, with a blank line where it starts a tool call
 * after some text. Throws on an error result. On abort it yields nothing more, reads on to the
 * `result` message, which comes once the SDK has saved the partial reply, and rejects with
 * `signal.reason`.
 */
export const textDeltas = async function* (
    messages: AsyncIterable<SDKMessage>,
    signal: AbortSignal,
): AsyncGenerator<string> {
    let textSinceBreak = false;

    try {
        signal.throwIfAborted();

        for await (const message of messages) {
            if (message.type === "system" && message.subtype === "mirror_error") {
                logger.warn("Saving the conversation failed: {error}", { error: message.error });
            }

            if (signal.aborted) {
                // Leaving the loop on the result waits for the SDK to finish saving.
                if (message.type === "result") break;

                continue;
            }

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
        /** Called for each turn, so the prompt can follow changes made during the session. */
        readonly systemPrompt?: () => string;
        readonly sdk?: Sdk;
        /** Without it every turn is a new session that is not saved. */
        readonly conversation?: BrainConversation;
        /** How long an interrupted turn may take to end before the SDK process is aborted. */
        readonly interruptTimeoutMs?: number;
        /** The clock for the date and time that start each prompt. */
        readonly now?: () => Date;
        /** The local time zone, by default the system's. */
        readonly timeZone?: string;
    },
): Brain => {
    const { gateway } = options;
    const models = { ...defaultModels, ...options.models };

    // Ends only once the SDK has fully stopped, which is when the conversation can be released.
    const run = async function* (
        turn: BrainTurn,
        sdk: Sdk,
        session: SessionOptions,
        asides: readonly Aside[],
        asidesRead: () => void,
    ): AsyncGenerator<string> {
        const context = {
            turn_id: turn.turn_id,
            signal: turn.signal,
            onSlow: () => {
                if (!turn.signal.aborted) turn.onSlowTool?.();
            },
        };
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

                if (!verdict.allowed) return { behavior: "deny", message: verdict.reason };
                if (!turn.signal.aborted) turn.onSlowTool?.();

                return { behavior: "allow" };
            } catch (error) {
                if (turn.signal.aborted) return { behavior: "deny", message: "Cancelled" };

                logger.warn("Permission check for {tool} failed: {error}", {
                    tool: name,
                    error,
                });

                return { behavior: "deny", message: `The permission check for ${name} failed` };
            }
        };
        // Without this, the model is called once more after the tool and repeats its words.
        const stopOnceSaid: HookCallback = () => Promise.resolve({ continue: !said });
        const model = models[turn.tier];
        const controller = new AbortController();
        let response: ReturnType<typeof query> | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let count = 0;
        let said = false;
        const started = Date.now();

        // Interrupting ends the turn quickly and keeps the partial reply, which aborting loses.
        const cancel = () => {
            const abort = () => controller.abort(turn.signal.reason);

            timer = setTimeout(abort, options.interruptTimeoutMs ?? interruptTimeoutMs);
            response?.interrupt().catch((error) => {
                logger.warn("Interrupting the turn failed: {error}", { error });
                abort();
            });
        };

        logger.debug("Brain turn started on {tier} with {model}", { tier: turn.tier, model });

        try {
            response = sdk.query({
                prompt: withTime(
                    withAsides(turn.prompt, asides),
                    (options.now ?? (() => new Date()))(),
                    options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
                ),
                options: {
                    abortController: controller,
                    includePartialMessages: true,
                    mcpServers: { [serverName]: server },
                    // Without this, the login's claude.ai connectors end up in the context.
                    strictMcpConfig: true,
                    tools,
                    permissionMode: "default",
                    canUseTool,
                    hooks: {
                        PostToolUse: gateway.tools.filter((t) => t.final).map((t) => ({
                            matcher: `mcp__${serverName}__${t.name}`,
                            hooks: [stopOnceSaid],
                        })),
                    },
                    // Claude Code adds the working directory and its auto memory to the context.
                    cwd: "/",
                    // 100k tokens is the smallest window, and the point where Haiku gets dearer.
                    settings: { autoMemoryEnabled: false, autoCompactWindow: 100_000 },
                    settingSources: [],
                    ...session,
                    model,
                    systemPrompt: options.systemPrompt?.(),
                },
            });
            asidesRead();
            turn.signal.addEventListener("abort", cancel, { once: true });

            for await (const delta of textDeltas(response, turn.signal)) {
                count++;
                said ||= delta.trim() !== "";
                yield delta;
            }
        } finally {
            turn.signal.removeEventListener("abort", cancel);
            clearTimeout(timer);
            response?.close();
            logger.debug("Brain turn ended after {deltas} deltas in {ms} ms", {
                deltas: count,
                ms: Date.now() - started,
            });
        }
    };

    return {
        stream: async function* (turn) {
            turn.signal.throwIfAborted();

            // Loaded here because the SDK reads environment variables when it is imported.
            const sdk = options.sdk ?? await import("@anthropic-ai/claude-agent-sdk");
            const held = await options.conversation?.begin(turn.signal);

            try {
                // The lock can be won just as the turn is cancelled.
                turn.signal.throwIfAborted();

                yield* run(
                    turn,
                    sdk,
                    held?.session ?? { persistSession: false },
                    held?.asides ?? [],
                    () => held?.asidesRead(),
                );
            } finally {
                held?.release();
            }
        },
    };
};
