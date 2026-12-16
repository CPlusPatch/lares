/**
 * A fake Agent SDK for tests, whose queries are scripted and take a moment to save, like the real
 * one does when it leaves a turn.
 * @module
 */
import type { query, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { type PushQueue, pushQueue } from "../speech/queue.ts";
import type { Sdk } from "./agent_sdk.ts";

export type Call = Parameters<typeof query>[0];

// The SDK's messages are large, so tests build only the fields the adapter reads.
const message = (fields: object): SDKMessage => fields as unknown as SDKMessage;

/** A text delta of the main agent. */
export const text = (text: string): SDKMessage =>
    message({
        type: "stream_event",
        parent_tool_use_id: null,
        event: { type: "content_block_delta", delta: { type: "text_delta", text } },
    });

/** A result message. */
export const result = (subtype: string): SDKMessage => message({ type: "result", subtype });

/** Resolves after `ms` milliseconds. */
export const wait = (ms = 1): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** How `interrupt` answers: with the result of an interrupted turn, with a failure, or not at all. */
export type InterruptBehaviour = "result" | "reject" | "silent";

export type ScriptedSdk = {
    sdk: Sdk;
    calls: Call[];
    /** How many times `interrupt` and `close` were called, and how many queries finished saving. */
    count: { interrupted: number; closed: number; saved: number };
};

/**
 * An SDK whose queries stream what `start` pushes. `save` runs when a query is left, before its
 * generator ends.
 */
export const scriptedSdk = (
    options: {
        interrupt?: InterruptBehaviour;
        start?: (call: Call, queue: PushQueue<SDKMessage>) => void;
        save?: (call: Call) => Promise<void>;
    } = {},
): ScriptedSdk => {
    const calls: Call[] = [];
    const count = { interrupted: 0, closed: 0, saved: 0 };
    const run = ((call: Call) => {
        calls.push(call);

        const queue = pushQueue<SDKMessage>();
        const generator = (async function* () {
            try {
                yield* queue.iterable;
            } finally {
                await wait();
                await options.save?.(call);
                count.saved++;
            }
        })() as ReturnType<typeof query>;

        generator.close = () => {
            count.closed++;
        };
        generator.interrupt = () => {
            count.interrupted++;

            switch (options.interrupt ?? "result") {
                case "reject":
                    return Promise.reject(new Error("the process is gone"));
                case "result":
                    queue.push(result("error_during_execution"));
                    break;
                case "silent":
                    break;
            }

            return Promise.resolve(undefined);
        };
        // Aborting kills the process, which ends the stream.
        call.options?.abortController?.signal.addEventListener("abort", queue.stop);
        options.start?.(call, queue);

        return generator;
    }) as typeof query;
    const sdk = {
        query: run,
        tool: () => ({}),
        createSdkMcpServer: () => ({}),
    } as unknown as Sdk;

    return { sdk, calls, count };
};
