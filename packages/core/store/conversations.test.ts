import { assertEquals, assertRejects } from "@std/assert";
import type { SessionKey, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";
import { openDatabase } from "./db.ts";
import { conversationStore } from "./conversations.ts";

const minute = 60_000;

const setup = (idleMs = 10 * minute) => {
    const db = openDatabase(":memory:");
    const clock = { at: Date.parse("2026-12-16T13:00:00Z") };
    const store = conversationStore(db, { idleMs, now: () => new Date(clock.at) });
    const key = (sessionId: string, subpath?: string): SessionKey => ({
        projectKey: "p",
        sessionId,
        ...(subpath === undefined ? {} : { subpath }),
    });

    return { db, clock, store, key };
};

const user = (uuid: string) => ({ type: "user", uuid, message: { content: "hi" } });

Deno.test("the first turn of an owner starts a conversation that resumes nothing", () => {
    const { store } = setup();

    const first = store.current("device:kitchen");

    assertEquals(first.resumes, false);
});

Deno.test("a latest conversation with no entries is reused and kept fresh", async () => {
    const { store, clock, key } = setup();
    const first = store.current("a");

    clock.at += 5 * minute;
    assertEquals(store.current("a"), { id: first.id, resumes: false });

    // An entry makes it no longer empty, and without a user message it isn't resumed.
    await store.sessionStore.append(key(first.id), [{ type: "queue-operation", uuid: "q1" }]);
    const next = store.current("a");

    assertEquals(next.resumes, false);
    assertEquals(next.id === first.id, false);
});

Deno.test("startNew makes the next turn use a new conversation", async () => {
    const { store, key } = setup();
    const { id } = store.current("a");
    await store.sessionStore.append(key(id), [user("u1")]);

    store.startNew("a");
    const next = store.current("a");

    assertEquals(next.resumes, false);
    assertEquals(next.id === id, false);
    assertEquals(store.current("a"), next);
});

Deno.test("startNew adds no conversation while the latest one is still empty", () => {
    const { db, store } = setup();
    const count = () =>
        (db.prepare("SELECT COUNT(*) AS n FROM conversations").get() as { n: number }).n;
    store.startNew("a");

    store.startNew("a");
    store.current("a");

    assertEquals(count(), 1);
});

Deno.test("a conversation with a user message is resumed until it has been idle too long", async () => {
    const { store, clock, key } = setup();
    const { id } = store.current("a");
    await store.sessionStore.append(key(id), [user("u1")]);

    clock.at += 9 * minute;
    assertEquals(store.current("a"), { id, resumes: true });

    clock.at += 10 * minute;
    const next = store.current("a");
    assertEquals(next.resumes, false);
    assertEquals(next.id === id, false);
});

Deno.test("a conversation without a user message is not resumed", async () => {
    const { store, key } = setup();
    const { id } = store.current("a");
    await store.sessionStore.append(key(id), [{ type: "queue-operation", uuid: "q1" }]);

    assertEquals(store.current("a").resumes, false);
});

Deno.test("each append keeps the conversation fresh", async () => {
    const { store, clock, key } = setup();
    const { id } = store.current("a");
    await store.sessionStore.append(key(id), [user("u1")]);

    clock.at += 9 * minute;
    await store.sessionStore.append(key(id), [{ type: "assistant", uuid: "a1" }]);
    clock.at += 9 * minute;

    assertEquals(store.current("a"), { id, resumes: true });
});

Deno.test("owners have separate conversations and the latest one wins", async () => {
    const { store, clock, key } = setup();
    const one = store.current("a").id;
    await store.sessionStore.append(key(one), [user("u1")]);
    const other = store.current("b").id;
    await store.sessionStore.append(key(other), [user("u2")]);

    assertEquals(store.current("a"), { id: one, resumes: true });
    assertEquals(store.current("b"), { id: other, resumes: true });

    clock.at += 20 * minute;
    const newer = store.current("a").id;
    await store.sessionStore.append(key(newer), [user("u3")]);

    assertEquals(store.current("a"), { id: newer, resumes: true });
});

Deno.test("load returns the entries in order, and null when there are none", async () => {
    const { store, key } = setup();
    const { id } = store.current("a");

    assertEquals(await store.sessionStore.load(key(id)), null);

    const entries = [user("u1"), { type: "assistant", uuid: "a1", nested: { n: [1, null] } }];
    await store.sessionStore.append(key(id), entries.slice(0, 1));
    await store.sessionStore.append(key(id), entries.slice(1));

    assertEquals(await store.sessionStore.load(key(id)), entries);
});

Deno.test("an entry with a uuid already stored is ignored, and one without is always added", async () => {
    const { store, key } = setup();
    const { id } = store.current("a");
    const title = { type: "custom-title", title: "x" };

    await store.sessionStore.append(key(id), [user("u1"), title]);
    await store.sessionStore.append(key(id), [user("u1"), title]);

    assertEquals(await store.sessionStore.load(key(id)), [user("u1"), title, title]);
});

Deno.test("subagent transcripts are not stored", async () => {
    const { store, key } = setup();
    const { id } = store.current("a");

    await store.sessionStore.append(key(id, "subagents/agent-1"), [user("u1")]);

    assertEquals(await store.sessionStore.load(key(id)), null);
    assertEquals(await store.sessionStore.load(key(id, "subagents/agent-1")), null);
});

Deno.test("an append for an unknown conversation rejects and stores nothing", async () => {
    const { store, db, key } = setup();

    await assertRejects(() => store.sessionStore.append(key("nope"), [user("u1")]));

    assertEquals(db.prepare("SELECT count(*) AS n FROM conversation_entries").get(), { n: 0 });
});

Deno.test("an append to a closed database rejects instead of throwing", async () => {
    const { store, db, key } = setup();
    const { id } = store.current("a");
    db.close();

    const saving = store.sessionStore.append(key(id), [user("u1")]);

    await assertRejects(() => saving);
});

Deno.test("a failed batch is rolled back whole", async () => {
    const { store, db, key } = setup();
    const { id } = store.current("a");
    const circular: SessionStoreEntry = { type: "assistant", uuid: "a1" };
    circular.self = circular;

    await assertRejects(() => store.sessionStore.append(key(id), [user("u1"), circular]));

    assertEquals(db.prepare("SELECT count(*) AS n FROM conversation_entries").get(), { n: 0 });
});

Deno.test("a new store on the same database continues the conversation", async () => {
    const { db, store, key } = setup();
    const { id } = store.current("a");
    await store.sessionStore.append(key(id), [user("u1")]);

    const again = conversationStore(db, {
        idleMs: 10 * minute,
        now: () => new Date("2026-12-16T13:01:00Z"),
    });

    assertEquals(again.current("a"), { id, resumes: true });
});
