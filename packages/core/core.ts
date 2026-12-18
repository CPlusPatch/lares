import { dirname } from "node:path";
import { getLogger } from "@logtape/logtape";
import { type CoreMessage, upstreamAudio } from "@lares/protocol";
import { agentSdkBrain } from "./brain/agent_sdk.ts";
import type { Brain } from "./brain/brain.ts";
import { type BrainConversation, brainConversations } from "./brain/conversations.ts";
import { systemPrompt } from "./brain/system_prompt.ts";
import type { Config } from "./config/load.ts";
import { conversationRunner, type ConversationSession, type Route } from "./conversation/runner.ts";
import type { Transcribe } from "./conversation/utterance.ts";
import type { HomeAssistantConversation } from "./home_assistant/conversation.ts";
import type { SpeechService } from "./speech/services.ts";
import { transcribe } from "./speech/stt.ts";
import { preloadVoices, synthesize } from "./speech/tts.ts";
import { turnVoice } from "./speech/voice.ts";
import { conversationStore } from "./store/conversations.ts";
import { openDatabase } from "./store/db.ts";
import { noteStore } from "./store/notes.ts";
import { sqliteAudit } from "./store/audit.ts";
import type { AuditEntry } from "./tools/audit.ts";
import { calculatorTool } from "./tools/calculator.ts";
import { endConversationTool } from "./tools/end_conversation.ts";
import { type ToolGateway, toolGateway } from "./tools/gateway.ts";
import { memoryTools } from "./tools/memory.ts";
import { timeTool } from "./tools/time.ts";
import type { Tool } from "./tools/tool.ts";

/** The core: state and tools shared by every conversation. */
export type Core = {
    /**
     * Starts a session for `device` that sends its messages to `send`, and speaks replies to
     * `sendAudio`.
     */
    openSession: (
        options: {
            device: string;
            send: (message: CoreMessage) => void;
            sendAudio?: (audio: Uint8Array) => void;
        },
    ) => ConversationSession;
    audit: ReturnType<typeof sqliteAudit>;
    /** Closes every open session, waits for their turns to be saved, then closes the database. */
    close: () => Promise<void>;
};

const logger = getLogger(["lares", "core"]);

const preloadTimeoutMs = 5000;

/**
 * Opens the database and wires the tools and the brain. `brain` defaults to the Agent SDK, and gets
 * the conversation of the device it serves. `tts` speaks replies to the sessions that have a
 * `sendAudio`, and `stt` hears the utterances. `homeAssistant` answers a turn before the brain does,
 * unless `home_assistant.fast_path` is off, and what it handled reaches the brain's next turn.
 * `mcpTools` returns the tools of the MCP servers that are connected now, and is read at each use.
 * `onToolCall` sees every tool call, also the `read` ones the audit log leaves out.
 * `onRoute` sees how each turn was routed.
 */
export const createCore = (
    options: {
        config: Config;
        brain?: (gateway: ToolGateway, conversation: BrainConversation) => Brain;
        tts?: SpeechService;
        stt?: SpeechService;
        homeAssistant?: HomeAssistantConversation;
        mcpTools?: () => readonly Tool[];
        onToolCall?: (entry: AuditEntry) => void;
        onRoute?: (route: Route) => void;
    },
): Core => {
    const { config } = options;

    if (config.store.path !== ":memory:") {
        Deno.mkdirSync(dirname(config.store.path), { recursive: true });
    }

    const db = openDatabase(config.store.path);
    const notes = noteStore(db);
    const audit = sqliteAudit(db);
    const tools = [timeTool(), calculatorTool(), ...memoryTools(notes)];
    const conversations = brainConversations({
        store: conversationStore(db, { idleMs: config.conversation.idle_timeout_min * 60_000 }),
        scope: config.conversation.scope,
    });
    const [defaultLanguage] = config.assistant.languages;
    const sessions = new Set<ConversationSession>();

    const makeBrain = (gateway: ToolGateway, device: string, speaks: boolean): Brain => {
        const conversation = conversations.forDevice(device);

        return options.brain?.(gateway, conversation) ?? agentSdkBrain({
            gateway,
            models: config.brain.models,
            systemPrompt: () =>
                systemPrompt({
                    name: config.assistant.name,
                    languages: config.assistant.languages,
                    speaks,
                    notes: notes.pinned(),
                }),
            conversation,
        });
    };

    // A turn doesn't wait for a service that is still starting, since a model download can take minutes.
    const readiness = (service?: SpeechService): () => boolean => {
        let ready = false;

        service?.ready.then(() => ready = true, () => {});

        return () => ready;
    };
    const ttsReady = readiness(options.tts);
    const sttReady = readiness(options.stt);

    const speak = (tts: SpeechService): Parameters<typeof turnVoice>[0]["synthesize"] =>
        async function* (text, signal, language) {
            if (!ttsReady()) {
                throw new Error(`The text-to-speech service at ${tts.uri} isn't ready.`);
            }

            yield* synthesize({ uri: tts.uri, text, language, signal });
        };

    const hear: Transcribe = (audio, signal) => {
        const { stt } = options;

        if (stt === undefined) {
            return Promise.reject(new Error("No speech-to-text service is configured."));
        }
        if (!sttReady()) {
            return Promise.reject(
                new Error(`The speech-to-text service at ${stt.uri} isn't ready.`),
            );
        }

        return transcribe({ uri: stt.uri, audio, format: upstreamAudio, signal });
    };

    return {
        audit,

        openSession: ({ device, send, sendAudio }) => {
            const { tts } = options;
            const runner = conversationRunner({
                send,
                speaker: sendAudio !== undefined,
                voice: tts && sendAudio
                    ? ({ turn_id, signal }) =>
                        turnVoice({
                            turn_id,
                            signal,
                            defaultLanguage,
                            send,
                            sendAudio,
                            synthesize: speak(tts),
                        })
                    : undefined,
                brain: (confirm, endConversation) =>
                    makeBrain(
                        toolGateway({
                            sources: [
                                tools,
                                [endConversationTool(endConversation)],
                                ...(options.mcpTools ? [options.mcpTools] : []),
                            ],
                            policy: config.policy,
                            audit,
                            confirm,
                            onCall: options.onToolCall,
                        }),
                        device,
                        tts !== undefined && sendAudio !== undefined,
                    ),
                tier: config.brain.default_tier,
                onRoute: options.onRoute,
                transcribe: hear,
                confirmationTimeoutMs: config.confirmations.timeout_s * 1000,
                defaultLanguage,
                startOver: (signal) => conversations.forDevice(device).reset(signal),
                homeAssistant: options.homeAssistant && config.home_assistant.fast_path
                    ? {
                        ask: options.homeAssistant,
                        minConfidence: config.home_assistant.min_confidence,
                        handled: (exchange) => conversations.forDevice(device).aside(exchange),
                    }
                    : undefined,
            });
            const session: ConversationSession = {
                ...runner,
                wake: (wakeWord) => {
                    // The voice loads while the user speaks.
                    if (tts && sendAudio && ttsReady()) {
                        const signal = AbortSignal.timeout(preloadTimeoutMs);

                        preloadVoices({ uri: tts.uri, signal }).catch((error: unknown) => {
                            logger.warn("Preloading the voices at {uri} failed: {error}", {
                                uri: tts.uri,
                                error,
                            });
                        });
                    }

                    runner.wake(wakeWord);
                },
                close: () => {
                    sessions.delete(session);
                    runner.close();
                },
            };

            sessions.add(session);

            return session;
        },

        close: async () => {
            for (const session of [...sessions]) session.close();

            // An interrupted turn is still saving its reply.
            await conversations.idle();
            db.close();
        },
    };
};
