/**
 * Live tests of the Agent SDK brain on the `fast` tier.
 * @module
 */
import { assert, assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import { agentSdkBrain } from "../brain/agent_sdk.ts";
import type { Brain } from "../brain/brain.ts";
import { systemPrompt } from "../brain/system_prompt.ts";
import { memoryAudit } from "../tools/audit.ts";
import { calculatorTool } from "../tools/calculator.ts";
import { toolGateway } from "../tools/gateway.ts";
import { timeTool } from "../tools/time.ts";
import type { Tool } from "../tools/tool.ts";
import { liveTest } from "./live.ts";

type Call = { name: string; input: unknown };

/** A brain with the time and calculator tools, and the calls it makes. */
const liveBrain = (systemPrompt?: () => string): { brain: Brain; calls: Call[] } => {
    const calls: Call[] = [];
    const record = (tool: Tool): Tool => ({
        ...tool,
        run: (input, context) => {
            calls.push({ name: tool.name, input });

            return tool.run(input, context);
        },
    });
    const gateway = toolGateway({
        sources: [[timeTool(), calculatorTool()].map(record)],
        audit: memoryAudit(),
        confirm: () => Promise.resolve(false),
    });

    return { brain: agentSdkBrain({ gateway, systemPrompt }), calls };
};

const ask = async (brain: Brain, prompt: string, signal: AbortSignal): Promise<string[]> => {
    const deltas: string[] = [];

    for await (
        const delta of brain.stream({ turn_id: crypto.randomUUID(), prompt, tier: "fast", signal })
    ) {
        deltas.push(delta);
    }

    return deltas;
};

liveTest("a reply streams as non-empty deltas", async (signal) => {
    const { brain } = liveBrain();

    const deltas = await ask(brain, "Say hello in one short sentence.", signal);

    assert(deltas.length > 0, "no deltas");
    assert(deltas.join("").trim() !== "", "the reply is empty");
});

liveTest(
    "aborting after the third delta rejects with the abort reason and stops",
    async (signal) => {
        const { brain } = liveBrain();
        const controller = new AbortController();
        const reason = new Error("test abort");
        let deltas = 0;

        const error = await assertRejects(async () => {
            for await (
                const _ of brain.stream({
                    turn_id: crypto.randomUUID(),
                    prompt: "Count from 1 to 50, one number per line.",
                    tier: "fast",
                    signal: AbortSignal.any([controller.signal, signal]),
                })
            ) {
                deltas++;
                if (deltas === 3) controller.abort(reason);
            }
        });

        assertStrictEquals(error, reason);
        assertEquals(deltas, 3);
    },
);

liveTest("the calculator is called for arithmetic and the reply has the result", async (signal) => {
    const { brain, calls } = liveBrain();

    const reply = (await ask(brain, "What is 1234 * 5678? Use the calculator tool.", signal))
        .join("");

    assert(calls.some((call) => call.name === "calculator"), "the calculator wasn't called");
    assert(reply.replace(/[,\s]/g, "").includes("7006652"), `no result in: ${reply}`);
});

liveTest(
    "the time tool is called with a time zone for the time in another place",
    async (signal) => {
        const { brain, calls } = liveBrain();

        await ask(brain, "What time is it in Tokyo right now?", signal);

        assert(
            calls.some((call) =>
                call.name === "time" && JSON.stringify(call.input).includes("time_zone")
            ),
            "the time tool wasn't called with a time zone",
        );
    },
);

liveTest("the local time is answered without any tool call", async (signal) => {
    const { brain, calls } = liveBrain();

    await ask(brain, "What time is it?", signal);

    assertEquals(calls.map((call) => call.name), []);
});

liveTest("a spoken reply from a web search has no links", async (signal) => {
    const { brain } = liveBrain(() =>
        systemPrompt({ name: "Lares", languages: ["en"], speaks: true, notes: [] })
    );

    const reply = (await ask(brain, "Search the web: who is the mayor of Paris right now?", signal))
        .join("");

    assert(reply.trim() !== "", "the reply is empty");
    assert(!/https?:|\]\(|sources:/i.test(reply), `links in: ${reply}`);
});
