import { dirname } from "node:path";
import type { CoreMessage } from "@lares/protocol";
import { agentSdkBrain } from "./brain/agent_sdk.ts";
import type { Brain } from "./brain/brain.ts";
import type { Config } from "./config/load.ts";
import { conversationRunner, type ConversationSession } from "./conversation/runner.ts";
import { openDatabase } from "./store/db.ts";
import { noteStore } from "./store/notes.ts";
import { sqliteAudit } from "./store/audit.ts";
import { calculatorTool } from "./tools/calculator.ts";
import { type ToolGateway, toolGateway } from "./tools/gateway.ts";
import { memoryTools } from "./tools/memory.ts";
import { timeTool } from "./tools/time.ts";

/** The core: state and tools shared by every conversation. */
export type Core = {
    /** Starts a conversation that sends its messages to `send`. */
    openSession: (send: (message: CoreMessage) => void) => ConversationSession;
    audit: ReturnType<typeof sqliteAudit>;
    /** Closes every open session, then the database. */
    close: () => void;
};

/** Opens the database and wires the tools and the brain. `brain` defaults to the Agent SDK. */
export const createCore = (
    options: { config: Config; brain?: (gateway: ToolGateway) => Brain },
): Core => {
    const { config } = options;
    const makeBrain = options.brain ??
        ((gateway) => agentSdkBrain({ gateway, models: config.brain.models }));

    if (config.store.path !== ":memory:") {
        Deno.mkdirSync(dirname(config.store.path), { recursive: true });
    }

    const db = openDatabase(config.store.path);
    const notes = noteStore(db);
    const audit = sqliteAudit(db);
    const tools = [timeTool(), calculatorTool(), ...memoryTools(notes)];
    const sessions = new Set<ConversationSession>();

    return {
        audit,

        openSession: (send) => {
            const runner = conversationRunner({
                send,
                brain: (confirm) =>
                    makeBrain(
                        toolGateway({ sources: [tools], policy: config.policy, audit, confirm }),
                    ),
                tier: config.brain.default_tier,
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
