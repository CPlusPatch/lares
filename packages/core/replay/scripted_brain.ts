import type { Brain } from "../brain/brain.ts";
import type { ToolGateway } from "../tools/gateway.ts";
import type { ExpectedTool } from "./corpus.ts";

/** A brain that calls each of `tools` through the gateway with its expected input, then says "Done." */
export const scriptedBrain =
    (tools: readonly ExpectedTool[]): (gateway: ToolGateway) => Brain => (gateway) => ({
        stream: async function* (turn) {
            const context = { turn_id: turn.turn_id, signal: turn.signal };

            for (const tool of tools) await gateway.call(tool.name, tool.input, context);

            yield "Done.";
        },
    });
