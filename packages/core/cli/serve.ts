import { getLogger } from "@logtape/logtape";
import { Command } from "@cliffy/command";
import { loadConfig } from "../config/load.ts";
import { createCore } from "../core.ts";
import { endpointServer } from "../endpoint/server.ts";
import { setUpLogging } from "../log.ts";

/** `lares serve`: runs the core and its endpoint gateway until SIGINT or SIGTERM. */
export const serveCommand = new Command()
    .description("Run the core.")
    .option("--config <path:string>", "Config file. Defaults to $LARES_CONFIG, then the XDG path.")
    .action(async ({ config: path }) => {
        const config = await loadConfig({ env: Deno.env.toObject(), path });

        await setUpLogging(config.log);

        const logger = getLogger(["lares", "cli"]);
        const core = createCore({ config });
        const abort = new AbortController();
        const stop = (): void => {
            // A second signal skips the graceful shutdown.
            if (abort.signal.aborted) Deno.exit(130);

            abort.abort();
        };

        Deno.addSignalListener("SIGINT", stop);
        Deno.addSignalListener("SIGTERM", stop);

        if (Object.keys(config.endpoint.devices).length === 0) {
            logger.warning(
                "No device is configured, so none can connect. Run `lares token <device>` and add the output to the config.",
            );
        }

        try {
            await endpointServer({ core, endpoint: config.endpoint, signal: abort.signal })
                .finished;
        } finally {
            Deno.removeSignalListener("SIGINT", stop);
            Deno.removeSignalListener("SIGTERM", stop);
            core.close();
        }
    });
