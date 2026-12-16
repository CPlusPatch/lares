/**
 * Live tests of the core over WebSocket with the real Agent SDK brain.
 * @module
 */
import type { CoreMessage } from "@lares/protocol";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { connectedClient, until, withE2eServer } from "../endpoint/test_server.ts";
import { liveTest, timeoutMs } from "./live.ts";

const isDone = (messages: CoreMessage[]): boolean =>
    messages.some((m) => m.type === "turn_state" && m.state === "done");

liveTest("a plain turn goes thinking, replying, done with a reply", async () => {
    await withE2eServer({}, async (connect) => {
        const client = await connectedClient(connect);

        client.send({ type: "text", text: "Say hi." });
        await client.waitFor(isDone, timeoutMs);

        const states = client.messages.flatMap((m) => m.type === "turn_state" ? [m.state] : []);
        const reply = client.messages.flatMap((m) => m.type === "reply_delta" ? [m.text] : [])
            .join("");
        assertEquals(states, ["thinking", "replying", "done"]);
        assert(reply.trim() !== "", "the reply is empty");
    });
});

liveTest("a note is saved once the user types yes to its confirmation", async () => {
    await withE2eServer({}, async (connect, core) => {
        const client = await connectedClient(connect);

        client.send({ type: "text", text: "Remember that I need milk." });
        await client.waitFor(
            (messages) => messages.some((m) => m.type === "confirmation_request"),
            timeoutMs,
        );
        client.send({ type: "text", text: "yes" });
        await client.waitFor(isDone, timeoutMs);

        const rows = core.audit.recent(10);
        assert(
            rows.some((row) => row.tool === "remember" && row.approved === true),
            `no approved remember row in: ${JSON.stringify(rows)}`,
        );
    });
});

liveTest("a preference is pinned and applies to the next conversation", async () => {
    await withE2eServer({}, async (connect, core) => {
        const client = await connectedClient(connect);
        const sent: CoreMessage[] = [];
        const otherDevice = core.openSession({ device: "desk", send: (m) => sent.push(m) });

        client.send({ type: "text", text: "Remember to always give temperatures in Fahrenheit." });
        await client.waitFor(
            (messages) => messages.some((m) => m.type === "confirmation_request"),
            timeoutMs,
        );
        client.send({ type: "text", text: "yes" });
        await client.waitFor(isDone, timeoutMs);
        otherDevice.text("What does water freeze at?");
        await until(() => isDone(sent), timeoutMs);

        const reply = sent.flatMap((m) => m.type === "reply_delta" ? [m.text] : []).join("");
        assertStringIncludes(reply, "32");
    });
});
