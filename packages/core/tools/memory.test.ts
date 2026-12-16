import { assertEquals, assertRejects } from "@std/assert";
import { openDatabase } from "../store/db.ts";
import { noteStore } from "../store/notes.ts";
import { memoryAudit } from "./audit.ts";
import { toolGateway } from "./gateway.ts";
import { memoryTools } from "./memory.ts";
import type { Tool } from "./tool.ts";

const ctx = { signal: new AbortController().signal };

const setup = () => {
    const notes = noteStore(openDatabase(":memory:"), {
        now: () => new Date("2026-12-16T13:05:00Z"),
    });
    const tools = memoryTools(notes);
    const tool = (name: string): Tool => tools.find((t) => t.name === name) as Tool;

    return { notes, tool };
};

Deno.test("remember saves a note and asks first", async () => {
    const { notes, tool } = setup();
    const remember = tool("remember");

    assertEquals(remember.question?.({ text: "milk" }), 'Should I remember "milk"?');
    assertEquals(await remember.run({ text: "milk" }, ctx), "Saved note #1.");
    assertEquals(notes.get(1)?.text, "milk");
});

Deno.test("recall lists matching notes, one per line", async () => {
    const { notes, tool } = setup();
    notes.add("buy milk");
    notes.add("call Bob");
    const recall = tool("recall");

    assertEquals(
        await recall.run({ query: "milk", limit: 5 }, ctx),
        "#1 (2026-12-16): buy milk",
    );
    assertEquals(
        await recall.run({ query: "", limit: 5 }, ctx),
        "#2 (2026-12-16): call Bob\n#1 (2026-12-16): buy milk",
    );
    assertEquals(await recall.run({ query: "zebra", limit: 5 }, ctx), "No notes found.");
});

Deno.test("recall defaults the limit and bounds it", () => {
    const { tool } = setup();
    const schema = tool("recall").input;

    assertEquals(schema.parse({ query: "" }), { query: "", limit: 5 });
    assertEquals(schema.safeParse({ query: "", limit: 21 }).success, false);
    assertEquals(schema.safeParse({ query: "", limit: 0 }).success, false);
});

Deno.test("forget asks with the note text and deletes it", async () => {
    const { notes, tool } = setup();
    notes.add("buy milk");
    const forget = tool("forget");

    assertEquals(forget.question?.({ id: 1 }), 'Should I forget "buy milk"?');
    assertEquals(forget.question?.({ id: 9 }), "Should I forget note #9?");
    assertEquals(await forget.run({ id: 1 }, ctx), "Forgot note #1.");
    assertEquals(notes.get(1), undefined);
    await assertRejects(() => forget.run({ id: 1 }, ctx), Error, "No note #1");
});

Deno.test("the gateway confirms remember but not recall", async () => {
    const { tool } = setup();
    const questions: string[] = [];
    const audit = memoryAudit();
    const gateway = toolGateway({
        sources: [[tool("remember"), tool("recall")]],
        audit,
        confirm: (request) => {
            questions.push(request.question);
            return Promise.resolve(true);
        },
    });
    const context = { turn_id: "t1", signal: ctx.signal };

    const saved = await gateway.call("remember", { text: "milk" }, context);
    const found = await gateway.call("recall", { query: "milk" }, context);

    assertEquals(saved, { ok: true, text: "Saved note #1." });
    assertEquals(found, { ok: true, text: "#1 (2026-12-16): milk" });
    assertEquals(questions, ['Should I remember "milk"?']);
    assertEquals(audit.entries().map((entry) => entry.tool), ["remember"]);
});
