import { assertEquals, assertRejects } from "@std/assert";
import { ownerLock } from "./owner_lock.ts";

const never = new AbortController().signal;

// Lets the promise callbacks that are already queued run.
const settle = () => new Promise((resolve) => setTimeout(resolve, 1));

Deno.test("a free owner is acquired at once", async () => {
    const lock = ownerLock();

    const release = await lock.acquire("a", never);
    release();

    await lock.idle();
});

Deno.test("holders of one owner run one after another, in order", async () => {
    const lock = ownerLock();
    const order: string[] = [];
    const run = async (name: string) => {
        const release = await lock.acquire("a", never);
        order.push(`${name} start`);
        await settle();
        order.push(`${name} end`);
        release();
    };

    await Promise.all([run("1"), run("2"), run("3")]);

    assertEquals(order, ["1 start", "1 end", "2 start", "2 end", "3 start", "3 end"]);
});

Deno.test("different owners do not wait for each other", async () => {
    const lock = ownerLock();
    const held = await lock.acquire("a", never);

    const other = await lock.acquire("b", never);

    other();
    held();
});

Deno.test("a waiter that aborts rejects with the reason and later waiters still wait for the holder", async () => {
    const lock = ownerLock();
    const holder = await lock.acquire("a", never);
    const controller = new AbortController();
    const reason = new Error("stop");
    const aborted = lock.acquire("a", controller.signal);
    let acquired = false;
    const later = lock.acquire("a", never).then((release) => {
        acquired = true;

        return release;
    });

    controller.abort(reason);

    assertEquals(await assertRejects(() => aborted), reason);
    await settle();
    assertEquals(acquired, false);

    holder();
    (await later)();
    await lock.idle();
});

Deno.test("an abort after the lock is held changes nothing", async () => {
    const lock = ownerLock();
    const controller = new AbortController();

    const release = await lock.acquire("a", controller.signal);
    controller.abort();
    release();

    await lock.idle();
});

Deno.test("a signal already aborted rejects without taking the lock", async () => {
    const lock = ownerLock();
    const reason = new Error("stop");

    await assertRejects(() => lock.acquire("a", AbortSignal.abort(reason)));

    await lock.idle();
    const release = await lock.acquire("a", never);
    release();
});

Deno.test("idle waits for the holder and the waiters", async () => {
    const lock = ownerLock();
    const holder = await lock.acquire("a", never);
    const waiter = lock.acquire("a", never);
    let idle = false;
    const done = lock.idle().then(() => idle = true);

    await settle();
    assertEquals(idle, false);

    holder();
    (await waiter)();
    await done;

    assertEquals(idle, true);
});

Deno.test("releasing twice is harmless", async () => {
    const lock = ownerLock();
    const first = await lock.acquire("a", never);
    const second = lock.acquire("a", never);

    first();
    first();
    (await second)();

    await lock.idle();
});
