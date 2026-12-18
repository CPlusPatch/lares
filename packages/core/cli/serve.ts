import { getLogger } from "@logtape/logtape";
import { Command } from "@cliffy/command";
import { loadConfig } from "../config/load.ts";
import { type Core, createCore } from "../core.ts";
import { endpointServer } from "../endpoint/server.ts";
import { homeAssistantConversation } from "../home_assistant/conversation.ts";
import { readToken } from "../home_assistant/token.ts";
import { setUpLogging } from "../log.ts";
import { startSpeech } from "../speech/services.ts";
import { startMcpServers } from "../tools/mcp/servers.ts";
import { stopSignals } from "./signals.ts";

/** `lares serve`: runs the core and its endpoint gateway until SIGINT or SIGTERM. */
export const serveCommand = new Command()
    .description("Run the core.")
    .option("--config <path:string>", "Config file. Defaults to $LARES_CONFIG, then the XDG path.")
    .action(async ({ config: path }) => {
        const config = await loadConfig({ env: Deno.env.toObject(), path });

        await setUpLogging(config.log);

        const logger = getLogger(["lares", "cli"]);
        const stop = stopSignals();
        const speech = startSpeech(config.speech, config.assistant.languages);
        const mcp = startMcpServers(config.tools.servers);
        let core: Core | undefined;
        let closing = false;

        const watch = (kind: "stt" | "tts"): void => {
            const service = speech[kind];

            service?.ready.then(
                () =>
                    logger.info("The {kind} service is ready at {uri}", { kind, uri: service.uri }),
                (error: Error) => {
                    // Closing the services at shutdown ends the wait with an error.
                    if (closing) return;

                    logger.error("The {kind} service failed: {message}", {
                        kind,
                        message: error.message,
                    });
                },
            );
        };

        try {
            const { url, token_file, agent_id, fast_path } = config.home_assistant;
            // The schema sets `url` and `token_file` together.
            const homeAssistant = fast_path && url !== undefined && token_file !== undefined
                ? homeAssistantConversation({
                    url,
                    token: await readToken(token_file),
                    agentId: agent_id,
                })
                : undefined;

            core = createCore({
                config,
                tts: speech.tts,
                stt: speech.stt,
                homeAssistant,
                mcpTools: mcp.tools,
            });

            if (Object.keys(config.endpoint.devices).length === 0) {
                logger.warning(
                    "No device is configured, so none can connect. Run `lares token <device>` and add the output to the config.",
                );
            }

            watch("stt");
            watch("tts");

            await endpointServer({ core, endpoint: config.endpoint, signal: stop.signal })
                .finished;
        } finally {
            closing = true;

            try {
                await core?.close();
            } finally {
                try {
                    await speech.close();
                } finally {
                    try {
                        await mcp.close();
                    } finally {
                        stop.dispose();
                    }
                }
            }
        }
    });
