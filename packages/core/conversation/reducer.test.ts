import type { TurnStateName } from "@lares/protocol";
import { assertEquals, assertStrictEquals } from "@std/assert";
import {
    type ConversationEvent,
    type ConversationState,
    type Effect,
    idle,
    reduce,
} from "./reducer.ts";

const run = (
    events: readonly ConversationEvent[],
    from: ConversationState = idle,
): readonly [ConversationState, readonly Effect[]] => {
    let state = from;
    const effects: Effect[] = [];

    for (const event of events) {
        const [next, out] = reduce(state, event);
        state = next;
        effects.push(...out);
    }

    return [state, effects];
};

const sendState = (turn_id: string, state: TurnStateName): Effect => ({
    type: "send",
    message: { type: "turn_state", turn_id, state },
});

const delta = (turn_id: string, text: string): Effect => ({
    type: "send",
    message: { type: "reply_delta", turn_id, text },
});

const c1 = {
    confirmation_id: "c1",
    question: "Unlock the door?",
    expires_at: "2026-01-01T00:00:30Z",
};
const c2 = {
    confirmation_id: "c2",
    question: "Turn off the lights?",
    expires_at: "2026-01-01T00:00:40Z",
};

const need = (c: typeof c1): ConversationEvent => ({
    type: "confirmation_needed",
    turn_id: "t1",
    ...c,
});

const ask = (c: typeof c1): Effect => ({
    type: "send",
    message: { type: "confirmation_request", turn_id: "t1", ...c },
});

const timer = (c: typeof c1): Effect => ({
    type: "start_confirmation_timer",
    confirmation_id: c.confirmation_id,
    expires_at: c.expires_at,
});

const clear = (confirmation_id: string): Effect => ({
    type: "clear_confirmation_timer",
    confirmation_id,
});

const resolve = (confirmation_id: string, approved: boolean): Effect => ({
    type: "resolve_confirmation",
    confirmation_id,
    approved,
});

const start: ConversationEvent = { type: "user_text", turn_id: "t1", text: "hi" };
const thinking: ConversationState = { phase: "thinking", turn_id: "t1" };
const confirming = (...pending: (typeof c1)[]): ConversationState => ({
    phase: "confirming",
    turn_id: "t1",
    pending,
});

Deno.test("a full text turn goes thinking, replying, idle", () => {
    const result = run([
        start,
        { type: "brain_delta", turn_id: "t1", text: "a" },
        { type: "brain_delta", turn_id: "t1", text: "b" },
        { type: "brain_done", turn_id: "t1" },
    ]);

    assertEquals(result, [idle, [
        sendState("t1", "thinking"),
        { type: "start_brain", turn_id: "t1", prompt: "hi" },
        sendState("t1", "replying"),
        delta("t1", "a"),
        delta("t1", "b"),
        sendState("t1", "done"),
    ]]);
});

Deno.test("brain_done with ends_conversation sends it with done", () => {
    const result = run([
        start,
        { type: "brain_done", turn_id: "t1", ends_conversation: true },
    ]);

    assertEquals(result[1].at(-1), {
        type: "send",
        message: { type: "turn_state", turn_id: "t1", state: "done", ends_conversation: true },
    });
});

Deno.test("brain_done with ends_conversation false leaves the key out", () => {
    const result = run([
        start,
        { type: "brain_done", turn_id: "t1", ends_conversation: false },
    ]);

    assertEquals(result[1].at(-1), sendState("t1", "done"));
});

Deno.test("a confirmation pauses the turn and approving resumes it", () => {
    const result = run([
        need(c1),
        { type: "confirmation_answered", confirmation_id: "c1", approved: true },
        { type: "brain_delta", turn_id: "t1", text: "ok" },
        { type: "brain_done", turn_id: "t1" },
    ], thinking);

    assertEquals(result, [idle, [
        timer(c1),
        sendState("t1", "confirming"),
        ask(c1),
        clear("c1"),
        resolve("c1", true),
        sendState("t1", "thinking"),
        sendState("t1", "replying"),
        delta("t1", "ok"),
        sendState("t1", "done"),
    ]]);
});

Deno.test("tapping deny resolves the confirmation as no", () => {
    const result = reduce(confirming(c1), {
        type: "confirmation_answered",
        confirmation_id: "c1",
        approved: false,
    });

    assertEquals(result, [thinking, [
        clear("c1"),
        resolve("c1", false),
        sendState("t1", "thinking"),
    ]]);
});

Deno.test("text while confirming asks the same question again", () => {
    const state = confirming(c1);

    const result = reduce(state, { type: "user_text", turn_id: "t2", text: "what?" });

    assertEquals(result, [state, [ask(c1)]]);
});

Deno.test("typing yes while confirming approves like tapping approve", () => {
    const typed = reduce(confirming(c1), { type: "user_text", turn_id: "t2", text: "Yes!" });
    const tapped = reduce(confirming(c1), {
        type: "confirmation_answered",
        confirmation_id: "c1",
        approved: true,
    });

    assertEquals(typed, tapped);
    assertEquals(typed, [thinking, [
        clear("c1"),
        resolve("c1", true),
        sendState("t1", "thinking"),
    ]]);
});

Deno.test("typing non while confirming declines", () => {
    const result = reduce(confirming(c1), { type: "user_text", turn_id: "t2", text: "non" });

    assertEquals(result, [thinking, [
        clear("c1"),
        resolve("c1", false),
        sendState("t1", "thinking"),
    ]]);
});

Deno.test("a typed yes with two pending answers only the head and asks the next", () => {
    const result = reduce(confirming(c1, c2), { type: "user_text", turn_id: "t2", text: "yes" });

    assertEquals(result, [confirming(c2), [clear("c1"), resolve("c1", true), ask(c2)]]);
});

Deno.test("an expired head counts as no and the turn goes on", () => {
    const result = reduce(confirming(c1), { type: "confirmation_expired", confirmation_id: "c1" });

    assertEquals(result, [thinking, [resolve("c1", false), sendState("t1", "thinking")]]);
});

Deno.test("an expired head with more queued asks the next one", () => {
    const result = reduce(confirming(c1, c2), {
        type: "confirmation_expired",
        confirmation_id: "c1",
    });

    assertEquals(result, [confirming(c2), [resolve("c1", false), ask(c2)]]);
});

Deno.test("a repeated confirmation request is ignored", () => {
    const state = confirming(c1);

    const result = reduce(state, need(c1));

    assertStrictEquals(result[0], state);
    assertEquals(result[1], []);
});

Deno.test("a delta while confirming is sent without changing state", () => {
    const state = confirming(c1);

    const result = reduce(state, { type: "brain_delta", turn_id: "t1", text: "hm" });

    assertEquals(result, [state, [delta("t1", "hm")]]);
});

Deno.test("a second confirmation is queued and asked after the first is answered", () => {
    const queued = run([need(c1), need(c2)], thinking);

    assertEquals(queued, [confirming(c1, c2), [
        timer(c1),
        sendState("t1", "confirming"),
        ask(c1),
        timer(c2),
    ]]);

    const result = reduce(queued[0], {
        type: "confirmation_answered",
        confirmation_id: "c1",
        approved: true,
    });

    assertEquals(result, [confirming(c2), [clear("c1"), resolve("c1", true), ask(c2)]]);
});

Deno.test("a queued confirmation that expires is dropped as no, silently", () => {
    const result = reduce(confirming(c1, c2), {
        type: "confirmation_expired",
        confirmation_id: "c2",
    });

    assertEquals(result, [confirming(c1), [resolve("c2", false)]]);
});

Deno.test("answering a queued confirmation is ignored", () => {
    const state = confirming(c1, c2);

    const result = reduce(state, {
        type: "confirmation_answered",
        confirmation_id: "c2",
        approved: true,
    });

    assertStrictEquals(result[0], state);
    assertEquals(result[1], []);
});

Deno.test("cancel without an id stops the current turn", () => {
    const result = reduce({ phase: "replying", turn_id: "t1" }, { type: "cancel" });

    assertEquals(result, [idle, [
        { type: "abort_turn", turn_id: "t1" },
        sendState("t1", "cancelled"),
    ]]);
});

Deno.test("cancel with the matching id stops the turn", () => {
    const result = reduce(thinking, { type: "cancel", turn_id: "t1" });

    assertEquals(result, [idle, [
        { type: "abort_turn", turn_id: "t1" },
        sendState("t1", "cancelled"),
    ]]);
});

Deno.test("cancel with another id is ignored", () => {
    const result = reduce(thinking, { type: "cancel", turn_id: "t9" });

    assertStrictEquals(result[0], thinking);
    assertEquals(result[1], []);
});

Deno.test("cancel when idle is ignored", () => {
    const result = reduce(idle, { type: "cancel" });

    assertStrictEquals(result[0], idle);
    assertEquals(result[1], []);
});

Deno.test("cancel while confirming clears every timer and does not resolve", () => {
    const result = reduce(confirming(c1, c2), { type: "cancel" });

    assertEquals(result, [idle, [
        { type: "abort_turn", turn_id: "t1" },
        clear("c1"),
        clear("c2"),
        sendState("t1", "cancelled"),
    ]]);
});

Deno.test("text mid-turn cancels the turn and starts a new one", () => {
    const result = reduce({ phase: "replying", turn_id: "t1" }, {
        type: "user_text",
        turn_id: "t2",
        text: "new",
    });

    assertEquals(result, [{ phase: "thinking", turn_id: "t2" }, [
        { type: "abort_turn", turn_id: "t1" },
        sendState("t1", "cancelled"),
        sendState("t2", "thinking"),
        { type: "start_brain", turn_id: "t2", prompt: "new" },
    ]]);
});

Deno.test("a brain failure clears every timer, reports an error and ends the turn", () => {
    const result = reduce(confirming(c1, c2), {
        type: "brain_failed",
        turn_id: "t1",
        message: "down",
    });

    assertEquals(result, [idle, [
        clear("c1"),
        clear("c2"),
        {
            type: "send",
            message: { type: "error", code: "brain_unavailable", message: "down", turn_id: "t1" },
        },
        sendState("t1", "failed"),
    ]]);
});

Deno.test("the brain finishing while confirming clears every timer", () => {
    const result = reduce(confirming(c1, c2), { type: "brain_done", turn_id: "t1" });

    assertEquals(result, [idle, [clear("c1"), clear("c2"), sendState("t1", "done")]]);
});

Deno.test("stale events return the same state and no effects", () => {
    const state = run([
        start,
        { type: "user_text", turn_id: "t2", text: "again" },
    ])[0];
    const stale: ConversationEvent[] = [
        { type: "brain_delta", turn_id: "t1", text: "late" },
        { type: "brain_done", turn_id: "t1" },
        { type: "brain_failed", turn_id: "t1", message: "late" },
        { type: "confirmation_answered", confirmation_id: "nope", approved: true },
        { type: "confirmation_expired", confirmation_id: "nope" },
        need(c2),
    ];

    for (const event of stale) {
        const result = reduce(state, event);

        assertStrictEquals(result[0], state);
        assertEquals(result[1], []);
    }

    assertStrictEquals(reduce(idle, stale[1])[0], idle);
});
