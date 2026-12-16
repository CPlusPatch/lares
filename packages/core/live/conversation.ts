/**
 * Live tests that the core remembers earlier turns, with the real Agent SDK brain.
 * @module
 */
import type { CoreMessage } from "@lares/protocol";
import { assert, assertStringIncludes } from "@std/assert";
import type { Config } from "../config/load.ts";
import { type Client, config, connectedClient, withE2eServer } from "../endpoint/test_server.ts";
import { liveTest, timeoutMs } from "./live.ts";

// A cancelled turn is not the end of the turn that follows it.
const isOver = (message: CoreMessage): boolean =>
    message.type === "turn_state" && (message.state === "done" || message.state === "failed");

const replyOf = (messages: CoreMessage[]): string =>
    messages.flatMap((m) => m.type === "reply_delta" ? [m.text] : []).join("");

/** Sends `text` and returns what the core sent as a reply to it, once the turn is over. */
const ask = async (client: Client, text: string): Promise<string> => {
    const from = client.messages.length;

    client.send({ type: "text", text });
    await client.waitFor((messages) => messages.slice(from).some(isOver), timeoutMs);

    return replyOf(client.messages.slice(from));
};

/** Runs `run` with a config whose database is in a temporary directory. */
const withTempStore = async (run: (config: Config) => Promise<void>) => {
    const dir = await Deno.makeTempDir({ prefix: "lares-live-" });

    try {
        await run({ ...config, store: { path: `${dir}/lares.db` } });
    } finally {
        await Deno.remove(dir, { recursive: true });
    }
};

liveTest("a follow-up turn knows what an earlier turn said", async () => {
    await withTempStore((config) =>
        withE2eServer({ config }, async (connect) => {
            const client = await connectedClient(connect);

            await ask(client, "My cat is called Biscuit. Reply with just OK.");
            const reply = await ask(client, "What is my cat called? Answer in one word.");

            assertStringIncludes(reply, "Biscuit");
        })
    );
});

liveTest("the turn after a cancelled one knows what the cancelled turn was asked", async () => {
    await withTempStore((config) =>
        withE2eServer({ config }, async (connect) => {
            const client = await connectedClient(connect);

            client.send({
                type: "text",
                text: "My favourite number is 4242. Now count from 1 to 300, one number per line.",
            });
            await client.waitFor(
                (messages) => messages.some((m) => m.type === "reply_delta"),
                timeoutMs,
            );
            client.send({ type: "cancel" });
            await ask(client, "What is my favourite number? Answer with just the number.");

            const cancelled = client.messages.findLastIndex((m) =>
                m.type === "turn_state" && m.state === "cancelled"
            );
            assert(cancelled >= 0, "the first turn wasn't cancelled");
            const reply = replyOf(client.messages.slice(cancelled));

            assertStringIncludes(reply, "4242");
        })
    );
});

liveTest("a new core on the same database still knows an earlier turn", async () => {
    await withTempStore(async (config) => {
        await withE2eServer({ config }, async (connect) => {
            const client = await connectedClient(connect);

            await ask(client, "My cat is called Biscuit. Reply with just OK.");
        });

        await withE2eServer({ config }, async (connect) => {
            const client = await connectedClient(connect);

            const reply = await ask(client, "What is my cat called? Answer in one word.");

            assertStringIncludes(reply, "Biscuit");
        });
    });
});
