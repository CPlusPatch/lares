import { assertEquals } from "@std/assert";
import { pushQueue } from "./queue.ts";

const collect = async <T>(source: AsyncIterable<T>): Promise<T[]> => {
    const items: T[] = [];

    for await (const item of source) items.push(item);

    return items;
};

Deno.test("a queue gives items in order, falsy ones too, and finishes after end", async () => {
    const queue = pushQueue<string | number | undefined>();

    queue.push("");
    queue.push(0);
    queue.push(undefined);
    queue.end();
    queue.push("late");

    assertEquals(await collect(queue.iterable), ["", 0, undefined]);
});

Deno.test("a reader waiting for an item gets it when it is pushed", async () => {
    const queue = pushQueue<number>();
    const reading = collect(queue.iterable);

    await new Promise((resolve) => setTimeout(resolve, 5));
    queue.push(1);
    queue.push(2);
    queue.end();

    assertEquals(await reading, [1, 2]);
});

Deno.test("stop drops the unread items and finishes the reader", async () => {
    const queue = pushQueue<number>();
    const reading = collect(queue.iterable);

    queue.push(1);
    queue.stop();
    queue.push(2);

    assertEquals(await reading, []);
    assertEquals(await collect(queue.iterable), []);
});

Deno.test("a reader that leaves early stops the queue", async () => {
    const queue = pushQueue<number>();

    queue.push(1);
    queue.push(2);

    for await (const item of queue.iterable) {
        assertEquals(item, 1);
        break;
    }
    queue.push(3);

    assertEquals(await collect(queue.iterable), []);
});
