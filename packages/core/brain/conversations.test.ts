import { assertEquals, assertRejects } from "@std/assert";
import { type ConversationStore, conversationStore } from "../store/conversations.ts";
import { openDatabase } from "../store/db.ts";
import { brainConversations } from "./conversations.ts";
import { wait } from "./test_sdk.ts";

const minute = 60_000;
const never = new AbortController().signal;

const setup = (scope: "device" | "house" = "device") => {
    const db = openDatabase(":memory:");
    const clock = { at: Date.parse("2026-12-16T13:00:00Z") };
    const store = conversationStore(db, { idleMs: 10 * minute, now: () => new Date(clock.at) });

    return { db, clock, store, conversations: brainConversations({ store, scope }) };
};

// Stands in for the SDK: a turn that has run leaves a user message in the transcript.
const say = async (store: ConversationStore, session: { sessionId?: string; resume?: string }) => {
    const sessionId = session.sessionId ?? session.resume ?? "";

    await store.sessionStore.append({ projectKey: "p", sessionId }, [
        { type: "user", uuid: crypto.randomUUID() },
    ]);

    return sessionId;
};

Deno.test("the first turn starts a session and the next one resumes it", async () => {
    const { store, conversations } = setup();
    const device = conversations.forDevice("kitchen");

    const first = await device.begin(never);
    const id = await say(store, first.session);
    first.release();
    const second = await device.begin(never);
    second.release();

    assertEquals(first.session.sessionId, id);
    assertEquals(first.session.resume, undefined);
    assertEquals(first.session.sessionStore, store.sessionStore);
    assertEquals(second.session.resume, id);
    assertEquals(second.session.sessionId, undefined);
});

Deno.test("after the idle timeout a turn starts a new session", async () => {
    const { clock, store, conversations } = setup();
    const device = conversations.forDevice("kitchen");
    const first = await device.begin(never);
    const id = await say(store, first.session);
    first.release();

    clock.at += 11 * minute;
    const next = await device.begin(never);
    next.release();

    assertEquals(next.session.resume, undefined);
    assertEquals(next.session.sessionId === id, false);
});

Deno.test("devices have their own conversation, and the house shares one", async () => {
    for (const scope of ["device", "house"] as const) {
        const { store, conversations } = setup(scope);
        const kitchen = await conversations.forDevice("kitchen").begin(never);
        const id = await say(store, kitchen.session);
        kitchen.release();

        const garage = await conversations.forDevice("garage").begin(never);
        garage.release();

        assertEquals(garage.session.resume === id, scope === "house", scope);
    }
});

Deno.test("turns of one conversation wait for each other, whichever device they come from", async () => {
    const { conversations } = setup("house");
    const events: string[] = [];
    const turn = async (device: string, name: string) => {
        const held = await conversations.forDevice(device).begin(never);
        events.push(`${name} start`);
        await wait();
        events.push(`${name} end`);
        held.release();
    };

    await Promise.all([turn("kitchen", "1"), turn("kitchen", "2"), turn("garage", "3")]);

    assertEquals(events, ["1 start", "1 end", "2 start", "2 end", "3 start", "3 end"]);
});

Deno.test("a new turn after a cancelled one resumes from what the cancelled turn saved", async () => {
    const { store, conversations } = setup();
    const device = conversations.forDevice("kitchen");
    const cancelled = await device.begin(never);
    const id = await say(store, cancelled.session);
    const next = device.begin(never);
    let resumed: string | undefined;
    const done = next.then((held) => {
        resumed = held.session.resume;
        held.release();
    });

    await wait();
    assertEquals(resumed, undefined);

    cancelled.release();
    await done;

    assertEquals(resumed, id);
});

Deno.test("a turn that is cancelled while waiting rejects and holds nothing", async () => {
    const { conversations } = setup();
    const device = conversations.forDevice("kitchen");
    const holder = await device.begin(never);
    const controller = new AbortController();
    const reason = new Error("stop");
    const waiting = assertRejects(() => device.begin(controller.signal));

    controller.abort(reason);

    assertEquals(await waiting, reason);

    holder.release();
    (await device.begin(never)).release();
    await conversations.idle();
});

Deno.test("the lock is released when picking the conversation fails", async () => {
    const { db, store } = setup();
    const broken: ConversationStore = {
        ...store,
        current: () => {
            throw new Error("database is locked");
        },
    };
    const conversations = brainConversations({ store: broken, scope: "device" });

    await assertRejects(() => conversations.forDevice("kitchen").begin(never), Error, "locked");

    await conversations.idle();
    db.close();
});

Deno.test("idle waits for the turns that are running", async () => {
    const { conversations } = setup();
    const held = await conversations.forDevice("kitchen").begin(never);
    let idle = false;
    const done = conversations.idle().then(() => idle = true);

    await wait();
    assertEquals(idle, false);

    held.release();
    await done;

    assertEquals(idle, true);
});

Deno.test("reset makes the next turn start a new session", async () => {
    const { store, conversations } = setup();
    const device = conversations.forDevice("kitchen");
    const first = await device.begin(never);
    const id = await say(store, first.session);
    first.release();

    await device.reset(never);
    const next = await device.begin(never);
    next.release();

    assertEquals(next.session.resume, undefined);
    assertEquals(next.session.sessionId === id, false);
});

Deno.test("reset waits for a running turn and rejects when aborted first", async () => {
    const { conversations } = setup();
    const device = conversations.forDevice("kitchen");
    const held = await device.begin(never);
    const controller = new AbortController();
    const reset = device.reset(controller.signal);

    controller.abort(new Error("cancelled"));

    await assertRejects(() => reset, Error, "cancelled");
    held.release();
    await conversations.idle();
});

Deno.test("asides reach the owner's turns until one reads them", async () => {
    const { conversations } = setup();
    const kitchen = conversations.forDevice("kitchen");
    const first = { user: "turn off the light", reply: "Done." };
    const second = { user: "is it cold", reply: "No, it's 21 degrees." };

    kitchen.aside(first);
    kitchen.aside(second);
    conversations.forDevice("garage").aside({ user: "other", reply: "other" });

    const unread = await kitchen.begin(never);
    unread.release();
    const next = await kitchen.begin(never);
    next.asidesRead();
    next.release();
    const after = await kitchen.begin(never);
    after.release();

    assertEquals(unread.asides, [first, second]);
    assertEquals(next.asides, [first, second]);
    assertEquals(after.asides, []);
});

Deno.test("an aside made during a turn stays for the next one", async () => {
    const { conversations } = setup();
    const device = conversations.forDevice("kitchen");
    const before = { user: "turn off the light", reply: "Done." };
    const during = { user: "turn on the fan", reply: "Done." };

    device.aside(before);
    const turn = await device.begin(never);
    device.aside(during);
    turn.asidesRead();
    turn.release();
    const next = await device.begin(never);
    next.release();

    assertEquals(next.asides, [during]);
});

Deno.test("an owner keeps only the last ten asides", async () => {
    const { conversations } = setup();
    const device = conversations.forDevice("kitchen");
    const exchanges = Array.from({ length: 12 }, (_, i) => ({ user: `${i}`, reply: "Done." }));

    for (const exchange of exchanges) device.aside(exchange);
    const next = await device.begin(never);
    next.release();

    assertEquals(next.asides, exchanges.slice(2));
});

Deno.test("with scope house the devices share asides", async () => {
    const { conversations } = setup("house");
    const exchange = { user: "turn off the light", reply: "Done." };

    conversations.forDevice("kitchen").aside(exchange);

    const next = await conversations.forDevice("garage").begin(never);
    next.release();

    assertEquals(next.asides, [exchange]);
});

Deno.test("reset discards the asides", async () => {
    const { conversations } = setup();
    const device = conversations.forDevice("kitchen");

    device.aside({ user: "turn off the light", reply: "Done." });
    await device.reset(never);

    const next = await device.begin(never);
    next.release();

    assertEquals(next.asides, []);
});

Deno.test("asides made before the idle timeout don't reach the new conversation", async () => {
    const { clock, store, conversations } = setup();
    const device = conversations.forDevice("kitchen");
    const stale = { user: "turn off the light", reply: "Done." };
    const fresh = { user: "turn on the light", reply: "Done." };
    const first = await device.begin(never);
    await say(store, first.session);
    first.release();

    device.aside(stale);
    clock.at += 11 * minute;
    device.aside(fresh);
    const next = await device.begin(never);
    next.release();

    assertEquals(next.asides, [fresh]);
});

Deno.test("a turn after the idle timeout gets no asides from before it", async () => {
    const { clock, store, conversations } = setup();
    const device = conversations.forDevice("kitchen");
    const first = await device.begin(never);
    await say(store, first.session);
    first.release();

    device.aside({ user: "turn off the light", reply: "Done." });
    clock.at += 11 * minute;
    const next = await device.begin(never);
    next.release();

    assertEquals(next.asides, []);
});
