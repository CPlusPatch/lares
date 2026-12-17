import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { openDatabase } from "../store/db.ts";
import { type NoteStore, noteStore } from "../store/notes.ts";
import { memoryAudit } from "./audit.ts";
import { toolGateway } from "./gateway.ts";
import { maxPinned, maxPinnedLength, memoryTools } from "./memory.ts";
import type { Tool } from "./tool.ts";

const ctx = { signal: new AbortController().signal, turn_id: "t1" };

const setup = () => {
    const notes = noteStore(openDatabase(":memory:"), {
        now: () => new Date("2026-12-16T13:05:00Z"),
    });
    const tools = memoryTools(notes);
    const tool = (name: string): Tool => tools.find((t) => t.name === name) as Tool;

    return { notes, tool };
};

const full = (notes: NoteStore) => {
    for (let i = 1; i <= maxPinned; i++) notes.add(`note ${i}`, { pinned: true });
};

Deno.test("remember saves a note and asks first", async () => {
    const { notes, tool } = setup();
    const remember = tool("remember");

    assertEquals(
        remember.question?.({ text: "milk", pinned: false }, "en"),
        'Should I remember "milk"?',
    );
    assertEquals(await remember.run({ text: "milk", pinned: false }, ctx), "Saved note #1.");
    assertEquals(notes.get(1)?.text, "milk");
    assertEquals(notes.get(1)?.pinned, false);
});

Deno.test("remember pinned asks differently and says it applies everywhere", async () => {
    const { notes, tool } = setup();
    const remember = tool("remember");

    assertEquals(
        remember.question?.({ text: "Call me Sam", pinned: true }, "en"),
        'Should I always keep in mind "Call me Sam"?',
    );
    assertEquals(
        await remember.run({ text: "Call me Sam", pinned: true }, ctx),
        "Saved note #1. It applies to every conversation.",
    );
    assertEquals(notes.get(1)?.pinned, true);
});

Deno.test("remember needs pinned to be chosen", () => {
    const { tool } = setup();
    const schema = tool("remember").input;

    assertEquals(schema.safeParse({ text: "milk" }).success, false);
    assertEquals(schema.safeParse({ text: "milk", pinned: false }).success, true);
    assertEquals(Object.keys(schema.shape), ["text", "pinned"]);
});

Deno.test("a pinned note may have 400 characters but an unpinned one may have more", () => {
    const { tool } = setup();
    const schema = tool("remember").input;

    assertEquals(
        schema.safeParse({ text: "x".repeat(maxPinnedLength), pinned: true }).success,
        true,
    );
    assertEquals(
        schema.safeParse({ text: "x".repeat(maxPinnedLength + 1), pinned: true }).success,
        false,
    );
    assertEquals(
        schema.safeParse({ text: "x".repeat(maxPinnedLength + 1), pinned: false }).success,
        true,
    );
});

Deno.test("the 21st pinned note is refused before the user is asked", async () => {
    const { notes, tool } = setup();
    full(notes);
    const questions: string[] = [];
    const gateway = toolGateway({
        sources: [[tool("remember")]],
        audit: memoryAudit(),
        confirm: (request) => {
            questions.push(request.question("en"));
            return Promise.resolve(true);
        },
    });
    const context = { turn_id: "t1", signal: ctx.signal };

    const refused = await gateway.call("remember", { text: "one more", pinned: true }, context);
    const unpinned = await gateway.call("remember", { text: "one more", pinned: false }, context);

    assertEquals(refused.ok, false);
    assertStringIncludes(refused.ok ? "" : refused.error, "Nothing was saved");
    assertStringIncludes(refused.ok ? "" : refused.error, "unpin or forget");
    assertEquals(unpinned.ok, true);
    assertEquals(questions, ['Should I remember "one more"?']);
    assertEquals(notes.pinned().length, maxPinned);
});

Deno.test("remember checks the limit again when it runs", async () => {
    const { notes, tool } = setup();
    full(notes);

    await assertRejects(
        () => tool("remember").run({ text: "late", pinned: true }, ctx),
        Error,
        "Nothing was saved",
    );
    await assertRejects(
        () => tool("remember").run({ text: "x".repeat(401), pinned: true }, ctx),
        Error,
        "400 characters",
    );
    assertEquals(notes.recent(1)[0].text, `note ${maxPinned}`);
});

Deno.test("update_note asks about the change it makes", () => {
    const { notes, tool } = setup();
    notes.add("A");
    notes.add("P", { pinned: true });
    const question = tool("update_note").question;

    assertEquals(question?.({ id: 1, text: "B" }, "en"), 'Should I change that note to "B"?');
    assertEquals(question?.({ id: 1, pinned: true }, "en"), 'Should I always keep in mind "A"?');
    assertEquals(
        question?.({ id: 2, pinned: false }, "en"),
        'Should I stop keeping "P" in mind all the time?',
    );
    assertEquals(
        question?.({ id: 1, text: "B", pinned: true }, "en"),
        'Should I change that note to "B" and always keep it in mind?',
    );
    assertEquals(
        question?.({ id: 2, text: "Q", pinned: false }, "en"),
        'Should I change that note to "Q" and stop keeping it in mind all the time?',
    );
    assertEquals(
        question?.({ id: 2, text: "Q", pinned: true }, "en"),
        'Should I change that note to "Q"?',
    );
});

Deno.test("update_note changes a note and reports it", async () => {
    const { notes, tool } = setup();
    notes.add("A");

    assertEquals(
        await tool("update_note").run({ id: 1, text: "B", pinned: true }, ctx),
        "Updated note #1.",
    );

    assertEquals(notes.get(1)?.text, "B");
    assertEquals(notes.get(1)?.pinned, true);
});

Deno.test("update_note refuses an unknown note and an empty change", () => {
    const { notes, tool } = setup();
    notes.add("A");
    const schema = tool("update_note").input;

    assertEquals(schema.safeParse({ id: 9, text: "B" }).success, false);
    assertEquals(schema.safeParse({ id: 1 }).success, false);
    assertEquals(schema.safeParse({ id: 1, text: "B" }).success, true);
    assertEquals(Object.keys(schema.shape), ["id", "text", "pinned"]);
});

Deno.test("with 20 pinned notes, editing one works but pinning another does not", () => {
    const { notes, tool } = setup();
    full(notes);
    notes.add("loose");
    const schema = tool("update_note").input;

    assertEquals(schema.safeParse({ id: 1, text: "edited" }).success, true);
    assertEquals(schema.safeParse({ id: 1, text: "edited", pinned: true }).success, true);
    assertEquals(schema.safeParse({ id: 21, pinned: true }).success, false);
    assertEquals(schema.safeParse({ id: 21, text: "still loose" }).success, true);
    assertEquals(schema.safeParse({ id: 21, text: "x".repeat(500) }).success, true);
    assertEquals(schema.safeParse({ id: 1, text: "x".repeat(401) }).success, false);
    assertEquals(schema.safeParse({ id: 21, text: "x".repeat(401), pinned: true }).success, false);
});

Deno.test("update_note checks the limits again when it runs", async () => {
    const { notes, tool } = setup();
    full(notes);
    notes.add("loose");

    await assertRejects(
        () => tool("update_note").run({ id: 21, pinned: true }, ctx),
        Error,
        "Nothing was saved",
    );
    await assertRejects(
        () => tool("update_note").run({ id: 99, text: "x" }, ctx),
        Error,
        "No note #99",
    );
    assertEquals(notes.get(21)?.pinned, false);
});

Deno.test("recall lists matching notes, one per line", async () => {
    const { notes, tool } = setup();
    notes.add("buy milk");
    notes.add("call Bob", { pinned: true });
    const recall = tool("recall");

    assertEquals(
        await recall.run({ query: "milk", limit: 5 }, ctx),
        "#1 (2026-12-16): buy milk",
    );
    assertEquals(
        await recall.run({ query: "", limit: 5 }, ctx),
        "#2 (2026-12-16, pinned): call Bob\n#1 (2026-12-16): buy milk",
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

    assertEquals(forget.question?.({ id: 1 }, "en"), 'Should I forget "buy milk"?');
    assertEquals(forget.question?.({ id: 9 }, "en"), "Should I forget note #9?");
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
            questions.push(request.question("en"));
            return Promise.resolve(true);
        },
    });
    const context = { turn_id: "t1", signal: ctx.signal };

    const saved = await gateway.call("remember", { text: "milk", pinned: false }, context);
    const found = await gateway.call("recall", { query: "milk" }, context);

    assertEquals(saved, { ok: true, text: "Saved note #1." });
    assertEquals(found, { ok: true, text: "#1 (2026-12-16): milk" });
    assertEquals(questions, ['Should I remember "milk"?']);
    assertEquals(audit.entries().map((entry) => entry.tool), ["remember"]);
});

Deno.test("an update that changes nothing is refused before anyone is asked", () => {
    const { notes, tool } = setup();
    notes.add("Tea, no milk", { pinned: true });
    const { input } = tool("update_note");

    assertEquals(input.safeParse({ id: 1 }).success, false);
    assertEquals(input.safeParse({ id: 1, pinned: true }).success, false);
    assertEquals(input.safeParse({ id: 1, text: "Tea, no milk" }).success, false);
    assertEquals(input.safeParse({ id: 1, text: "Coffee", pinned: true }).success, true);
});

Deno.test("confirmation questions come in French", () => {
    const { notes, tool } = setup();
    notes.add("A");
    notes.add("P", { pinned: true });
    const remember = tool("remember").question;
    const update = tool("update_note").question;
    const forget = tool("forget").question;

    assertEquals(
        remember?.({ text: "le code", pinned: false }, "fr"),
        "Dois-je retenir «\u00a0le code\u00a0»\u00a0?",
    );
    assertEquals(
        remember?.({ text: "Appelle-moi Sam", pinned: true }, "fr"),
        "Dois-je toujours garder à l'esprit «\u00a0Appelle-moi Sam\u00a0»\u00a0?",
    );
    assertEquals(
        update?.({ id: 1, text: "B" }, "fr"),
        "Dois-je changer cette note en «\u00a0B\u00a0»\u00a0?",
    );
    assertEquals(
        update?.({ id: 1, pinned: true }, "fr"),
        "Dois-je toujours garder à l'esprit «\u00a0A\u00a0»\u00a0?",
    );
    assertEquals(
        update?.({ id: 2, pinned: false }, "fr"),
        "Dois-je cesser de garder «\u00a0P\u00a0» constamment à l'esprit\u00a0?",
    );
    assertEquals(
        update?.({ id: 1, text: "B", pinned: true }, "fr"),
        "Dois-je changer cette note en «\u00a0B\u00a0» et toujours la garder à l'esprit\u00a0?",
    );
    assertEquals(
        update?.({ id: 2, text: "Q", pinned: false }, "fr"),
        "Dois-je changer cette note en «\u00a0Q\u00a0» et cesser de la garder constamment " +
            "à l'esprit\u00a0?",
    );
    assertEquals(update?.({ id: 9, text: "Q" }, "fr"), "Dois-je changer la note n° 9\u00a0?");
    assertEquals(forget?.({ id: 1 }, "fr"), "Dois-je oublier «\u00a0A\u00a0»\u00a0?");
    assertEquals(forget?.({ id: 9 }, "fr"), "Dois-je oublier la note n° 9\u00a0?");
});

Deno.test("a language without questions gets them in English", () => {
    const { notes, tool } = setup();
    notes.add("A");

    assertEquals(
        tool("remember").question?.({ text: "milk", pinned: false }, "de"),
        'Should I remember "milk"?',
    );
    assertEquals(
        tool("update_note").question?.({ id: 1, text: "B" }, "de"),
        'Should I change that note to "B"?',
    );
    assertEquals(tool("forget").question?.({ id: 1 }, "de"), 'Should I forget "A"?');
});
