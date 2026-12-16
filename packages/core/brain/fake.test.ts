import { assertEquals, assertRejects } from "@std/assert";
import { fakeBrain } from "./fake.ts";

const turn = (signal: AbortSignal) =>
    ({ turn_id: "t", prompt: "p", tier: "fast", signal }) as const;

Deno.test("the fake brain yields the deltas of its reply", async () => {
    const brain = fakeBrain((turn) => [turn.prompt, "b"], { delayMs: 1 });
    const deltas: string[] = [];

    for await (const delta of brain.stream(turn(new AbortController().signal))) {
        deltas.push(delta);
    }

    assertEquals(deltas, ["p", "b"]);
});

Deno.test("aborting mid-stream rejects with the reason and yields no more", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const brain = fakeBrain(() => ["a", "b", "c"], { delayMs: 10 });
    const deltas: string[] = [];

    const error = await assertRejects(async () => {
        for await (const delta of brain.stream(turn(controller.signal))) {
            deltas.push(delta);
            controller.abort(reason);
        }
    });

    assertEquals(deltas, ["a"]);
    assertEquals(error, reason);
});

Deno.test("an already aborted signal rejects before any delta", async () => {
    const reason = new Error("stop");
    const brain = fakeBrain(() => ["a"]);

    const error = await assertRejects(async () => {
        for await (const _ of brain.stream(turn(AbortSignal.abort(reason)))) {
            throw new Error("unexpected delta");
        }
    });

    assertEquals(error, reason);
});

Deno.test("aborting on the last delta still rejects with the reason", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const brain = fakeBrain(() => ["a"]);

    const error = await assertRejects(async () => {
        for await (const _ of brain.stream(turn(controller.signal))) controller.abort(reason);
    });

    assertEquals(error, reason);
});

Deno.test("aborting while waiting between deltas rejects with the reason", async () => {
    const controller = new AbortController();
    const reason = new Error("stop");
    const brain = fakeBrain(() => ["a", "b"], { delayMs: 1_000 });
    const deltas: string[] = [];
    setTimeout(() => controller.abort(reason), 10);

    const error = await assertRejects(async () => {
        for await (const delta of brain.stream(turn(controller.signal))) deltas.push(delta);
    });

    assertEquals(deltas, ["a"]);
    assertEquals(error, reason);
});
