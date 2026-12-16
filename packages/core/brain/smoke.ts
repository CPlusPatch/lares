/**
 * Manual check of the Agent SDK brain. Uses the network and the Claude Code login.
 * @module
 */
import { getLogger } from "@logtape/logtape";
import { setUpLogging } from "../log.ts";
import { calculatorTool } from "../tools/calculator.ts";
import { memoryAudit } from "../tools/audit.ts";
import { toolGateway } from "../tools/gateway.ts";
import { timeTool } from "../tools/time.ts";
import { agentSdkBrain } from "./agent_sdk.ts";

const logger = getLogger(["lares", "smoke"]);
const encoder = new TextEncoder();

await setUpLogging({ level: "debug" });

const gateway = toolGateway({
    sources: [[timeTool(), calculatorTool()]],
    audit: memoryAudit(),
    confirm: (request) => {
        logger.info("Confirmation requested: {question}", { question: request.question });

        return Promise.resolve(false);
    },
});
const brain = agentSdkBrain({ gateway });

logger.info("Turn 1: streaming a reply");

for await (
    const delta of brain.stream({
        turn_id: crypto.randomUUID(),
        prompt: "Say hello in one short sentence.",
        tier: "fast",
        signal: new AbortController().signal,
    })
) {
    await Deno.stdout.write(encoder.encode(delta));
}

await Deno.stdout.write(encoder.encode("\n"));

logger.info("Turn 2: aborting after the 3rd delta");

const controller = new AbortController();
const reason = new Error("smoke abort");
let deltas = 0;
let rejected: unknown;

try {
    for await (
        const _ of brain.stream({
            turn_id: crypto.randomUUID(),
            prompt: "Count from 1 to 50, one number per line.",
            tier: "fast",
            signal: controller.signal,
        })
    ) {
        deltas++;
        if (deltas === 3) controller.abort(reason);
    }
} catch (error) {
    rejected = error;
}

logger.info("Turn 2 aborted: {aborted} after {deltas} deltas", {
    aborted: rejected === reason,
    deltas,
});

if (rejected !== reason) Deno.exit(1);
