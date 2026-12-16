import { dirname } from "node:path";
import { type CoreMessage, upstreamAudio } from "@lares/protocol";
import { agentSdkBrain } from "./brain/agent_sdk.ts";
import type { Brain } from "./brain/brain.ts";
import { systemPrompt } from "./brain/system_prompt.ts";
import type { Config } from "./config/load.ts";
import { conversationRunner, type ConversationSession } from "./conversation/runner.ts";
import type { Transcribe } from "./conversation/utterance.ts";
import type { SpeechService } from "./speech/services.ts";
import { transcribe } from "./speech/stt.ts";
import { synthesize } from "./speech/tts.ts";
import { turnVoice } from "./speech/voice.ts";
import { openDatabase } from "./store/db.ts";
import { noteStore } from "./store/notes.ts";
import { sqliteAudit } from "./store/audit.ts";
import { calculatorTool } from "./tools/calculator.ts";
import { type ToolGateway, toolGateway } from "./tools/gateway.ts";
import { memoryTools } from "./tools/memory.ts";
import { timeTool } from "./tools/time.ts";

/** The core: state and tools shared by every conversation. */
export type Core = {
    /** Starts a conversation that sends its messages to `send`, and speaks replies to `sendAudio`. */
    openSession: (
        options: { send: (message: CoreMessage) => void; sendAudio?: (audio: Uint8Array) => void },
    ) => ConversationSession;
    audit: ReturnType<typeof sqliteAudit>;
    /** Closes every open session, then the database. */
    close: () => void;
};

/**
 * Opens the database and wires the tools and the brain. `brain` defaults to the Agent SDK. `tts`
 * speaks replies to the sessions that have a `sendAudio`, and `stt` hears the utterances.
 */
export const createCore = (
    options: {
        config: Config;
        brain?: (gateway: ToolGateway) => Brain;
        tts?: SpeechService;
        stt?: SpeechService;
    },
): Core => {
    const { config } = options;
    const makeBrain = (gateway: ToolGateway, speaks: boolean): Brain =>
        options.brain?.(gateway) ?? agentSdkBrain({
            gateway,
            models: config.brain.models,
            systemPrompt: systemPrompt({ name: config.assistant.name, speaks }),
        });

    if (config.store.path !== ":memory:") {
        Deno.mkdirSync(dirname(config.store.path), { recursive: true });
    }

    const db = openDatabase(config.store.path);
    const notes = noteStore(db);
    const audit = sqliteAudit(db);
    const tools = [timeTool(), calculatorTool(), ...memoryTools(notes)];
    const sessions = new Set<ConversationSession>();

    // A turn doesn't wait for a service that is still starting, since a model download can take minutes.
    const readiness = (service?: SpeechService): () => boolean => {
        let ready = false;

        service?.ready.then(() => ready = true, () => {});

        return () => ready;
    };
    const ttsReady = readiness(options.tts);
    const sttReady = readiness(options.stt);

    const speak = (tts: SpeechService): Parameters<typeof turnVoice>[0]["synthesize"] =>
        async function* (text, signal) {
            if (!ttsReady()) {
                throw new Error(`The text-to-speech service at ${tts.uri} isn't ready.`);
            }

            yield* synthesize({ uri: tts.uri, text, signal });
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

        openSession: ({ send, sendAudio }) => {
            const { tts } = options;
            const runner = conversationRunner({
                send,
                voice: tts && sendAudio
                    ? ({ turn_id, signal }) =>
                        turnVoice({ turn_id, signal, send, sendAudio, synthesize: speak(tts) })
                    : undefined,
                brain: (confirm) =>
                    makeBrain(
                        toolGateway({ sources: [tools], policy: config.policy, audit, confirm }),
                        tts !== undefined && sendAudio !== undefined,
                    ),
                tier: config.brain.default_tier,
                transcribe: hear,
                confirmationTimeoutMs: config.confirmations.timeout_s * 1000,
            });
            const session: ConversationSession = {
                ...runner,
                close: () => {
                    sessions.delete(session);
                    runner.close();
                },
            };

            sessions.add(session);

            return session;
        },

        close: () => {
            for (const session of [...sessions]) session.close();

            db.close();
        },
    };
};
