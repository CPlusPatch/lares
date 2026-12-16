import type { CoreMessage } from "@lares/protocol";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { Brain } from "./brain/brain.ts";
import { loadConfig } from "./config/load.ts";
import { createCore } from "./core.ts";
import type { ToolGateway } from "./tools/gateway.ts";

const config = {
    ...await loadConfig({
        env: { HOME: "/nonexistent" },
        readTextFile: () => Promise.reject(new Deno.errors.NotFound()),
    }),
    store: { path: ":memory:" },
};

/** Saves "milk", then lists the notes, and says what both returned. */
const rememberBrain = (gateway: ToolGateway): Brain => ({
    stream: async function* (turn) {
        const context = { turn_id: turn.turn_id, signal: turn.signal };

        for (const [name, input] of [["remember", { text: "milk" }], ["recall", { query: "" }]]) {
            const result = await gateway.call(name as string, input, context);

            yield result.ok ? result.text : result.error;
        }
    },
});

const until = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 1000 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert(condition(), "timed out waiting");
};

const ask = async (approved: boolean) => {
    const core = createCore({ config, brain: rememberBrain });
    const sent: CoreMessage[] = [];
    const session = core.openSession({ send: (message) => sent.push(message) });

    session.text("remember milk");
    await until(() => sent.some((m) => m.type === "confirmation_request"));

    const asked = sent.find((m) => m.type === "confirmation_request");
    assert(asked?.type === "confirmation_request");
    session.answer(asked.confirmation_id, approved);
    await until(() => sent.some((m) => m.type === "turn_state" && m.state === "done"));

    const replies = sent.flatMap((m) => m.type === "reply_delta" ? [m.text] : []);
    const rows = core.audit.recent(10);
    core.close();

    return { asked, replies, rows };
};

Deno.test("an approved remember is confirmed, saved and audited", async () => {
    const { asked, replies, rows } = await ask(true);

    assertEquals(asked.question, 'Should I remember "milk"?');
    assertStringIncludes(replies[0], "Saved note");
    assertStringIncludes(replies[1], "milk");
    assertEquals(rows.length, 1);
    assertEquals(rows[0].tool, "remember");
    assertEquals(rows[0].outcome, "ok");
    assertEquals(rows[0].approved, true);
});

Deno.test("a declined remember saves nothing and is audited", async () => {
    const { replies, rows } = await ask(false);

    assertStringIncludes(replies[0], "declined");
    assertEquals(replies[1], "No notes found.");
    assertEquals(rows.length, 1);
    assertEquals(rows[0].outcome, "declined");
    assertEquals(rows[0].approved, false);
});

Deno.test("closing the core closes its open sessions", () => {
    const core = createCore({ config, brain: rememberBrain });
    const sent: CoreMessage[] = [];
    const session = core.openSession({ send: (message) => sent.push(message) });

    core.close();
    session.text("hello");

    assertEquals(sent, []);
});
