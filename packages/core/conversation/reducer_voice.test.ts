import type { TurnStateName } from "@lares/protocol";
import { assertEquals } from "@std/assert";
import {
    type ConversationEvent,
    type ConversationState,
    type Effect,
    idle,
    reduce,
} from "./reducer.ts";

const sendState = (turn_id: string, state: TurnStateName): Effect => ({
    type: "send",
    message: { type: "turn_state", turn_id, state },
});

const transcriptOf = (turn_id: string, text: string): Effect => ({
    type: "send",
    message: { type: "transcript", turn_id, text },
});

const speechError = (turn_id: string, message: string): Effect => ({
    type: "send",
    message: { type: "error", code: "speech_unavailable", message, turn_id },
});

const abort = (turn_id: string): Effect => ({ type: "abort_turn", turn_id });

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

const listening: ConversationState = { phase: "listening", turn_id: "t1" };
const transcribing: ConversationState = { phase: "transcribing", turn_id: "t1" };
const confirming = (...pending: (typeof c1)[]): ConversationState => ({
    phase: "confirming",
    turn_id: "t1",
    pending,
});

const thinking: ConversationState = { phase: "thinking", turn_id: "t1" };
const replying: ConversationState = { phase: "replying", turn_id: "t1" };

const wake: ConversationEvent = { type: "wake", turn_id: "t2" };

Deno.test("a wake when idle starts listening and transcription", () => {
    assertEquals(reduce(idle, wake), [
        { phase: "listening", turn_id: "t2" },
        [sendState("t2", "listening"), { type: "start_transcription", turn_id: "t2" }],
    ]);
});

for (
    const phase of ["listening", "transcribing", "thinking", "replying"] as const
) {
    Deno.test(`a wake while ${phase} cancels the turn and starts listening`, () => {
        assertEquals(reduce({ phase, turn_id: "t1" }, wake), [
            { phase: "listening", turn_id: "t2" },
            [
                abort("t1"),
                sendState("t1", "cancelled"),
                sendState("t2", "listening"),
                { type: "start_transcription", turn_id: "t2" },
            ],
        ]);
    });
}

Deno.test("a wake while confirming answers the question and sends no turn_state", () => {
    const state = confirming(c1, c2);

    assertEquals(reduce(state, wake), [state, [
        { type: "start_transcription", turn_id: "t1", confirmation_id: "c1" },
    ]]);
});

Deno.test("text while listening or transcribing cancels that turn and starts a new one", () => {
    for (const state of [listening, transcribing]) {
        assertEquals(reduce(state, { type: "user_text", turn_id: "t2", text: "hi" }), [
            { phase: "thinking", turn_id: "t2" },
            [
                abort("t1"),
                sendState("t1", "cancelled"),
                sendState("t2", "thinking"),
                { type: "start_brain", turn_id: "t2", prompt: "hi" },
            ],
        ]);
    }
});

Deno.test("cancel while listening or transcribing cancels the turn", () => {
    for (const state of [listening, transcribing]) {
        assertEquals(reduce(state, { type: "cancel" }), [
            idle,
            [abort("t1"), sendState("t1", "cancelled")],
        ]);
    }
});

Deno.test("utterance_end while listening moves to transcribing and sends thinking", () => {
    assertEquals(reduce(listening, { type: "utterance_end", turn_id: "t1" }), [
        transcribing,
        [sendState("t1", "thinking")],
    ]);
});

Deno.test("utterance_end elsewhere or for another turn does nothing", () => {
    const end = { type: "utterance_end", turn_id: "t1" } as const;
    const other = { type: "utterance_end", turn_id: "t9" } as const;

    for (
        const state of [idle, transcribing, confirming(c1), thinking]
    ) {
        assertEquals(reduce(state, end), [state, []]);
    }

    assertEquals(reduce(listening, other), [listening, []]);
});

Deno.test("a transcript while transcribing is sent and starts the brain", () => {
    assertEquals(reduce(transcribing, { type: "transcript", turn_id: "t1", text: "the time" }), [
        { phase: "thinking", turn_id: "t1" },
        [transcriptOf("t1", "the time"), {
            type: "start_brain",
            turn_id: "t1",
            prompt: "the time",
        }],
    ]);
});

Deno.test("a blank transcript while transcribing ends the turn as done", () => {
    assertEquals(reduce(transcribing, { type: "transcript", turn_id: "t1", text: " \n" }), [
        idle,
        [transcriptOf("t1", " \n"), abort("t1"), sendState("t1", "done")],
    ]);
});

Deno.test("a transcript outside transcribing for its turn does nothing", () => {
    const event = { type: "transcript", turn_id: "t1", text: "hi" } as const;

    for (const state of [idle, listening, confirming(c1), replying]) {
        assertEquals(reduce(state, event), [state, []]);
    }

    assertEquals(reduce(transcribing, { ...event, turn_id: "t9" }), [transcribing, []]);
});

const spoken = (text: string, confirmation_id = "c1"): ConversationEvent => ({
    type: "transcript",
    turn_id: "t1",
    text,
    confirmation_id,
});

Deno.test("a spoken yes to the pending confirmation approves it", () => {
    assertEquals(reduce(confirming(c1), spoken("Yes.")), [
        { phase: "thinking", turn_id: "t1" },
        [
            transcriptOf("t1", "Yes."),
            { type: "clear_confirmation_timer", confirmation_id: "c1" },
            { type: "resolve_confirmation", confirmation_id: "c1", approved: true },
            sendState("t1", "thinking"),
        ],
    ]);
});

Deno.test("a spoken no declines it and asks the next confirmation", () => {
    assertEquals(reduce(confirming(c1, c2), spoken("no")), [
        confirming(c2),
        [
            transcriptOf("t1", "no"),
            { type: "clear_confirmation_timer", confirmation_id: "c1" },
            { type: "resolve_confirmation", confirmation_id: "c1", approved: false },
            { type: "send", message: { type: "confirmation_request", turn_id: "t1", ...c2 } },
        ],
    ]);
});

Deno.test("an unclear spoken answer asks the same question again", () => {
    const state = confirming(c1);

    assertEquals(reduce(state, spoken("maybe later")), [state, [
        transcriptOf("t1", "maybe later"),
        { type: "send", message: { type: "confirmation_request", turn_id: "t1", ...c1 } },
    ]]);
});

Deno.test("a blank spoken answer is sent and nothing more", () => {
    const state = confirming(c1);

    assertEquals(reduce(state, spoken("  ")), [state, [transcriptOf("t1", "  ")]]);
});

Deno.test("a spoken yes for a confirmation that is gone sends nothing", () => {
    // Tapped or expired before the transcript arrived: the turn is thinking again.
    assertEquals(reduce(thinking, spoken("yes")), [thinking, []]);
    assertEquals(reduce(idle, spoken("yes")), [idle, []]);
});

Deno.test("a spoken yes never approves another confirmation", () => {
    // c1 was answered while the utterance ran, so c2 is first now.
    const state = confirming(c2);

    assertEquals(reduce(state, spoken("yes", "c1")), [state, []]);
    assertEquals(reduce(confirming(c1, c2), spoken("yes", "c2")), [confirming(c1, c2), []]);
});

Deno.test("a failed transcription while transcribing sends the error and fails the turn", () => {
    assertEquals(
        reduce(transcribing, { type: "transcription_failed", turn_id: "t1", message: "deaf" }),
        [idle, [speechError("t1", "deaf"), abort("t1"), sendState("t1", "failed")]],
    );
});

Deno.test("a failed transcription outside transcribing for its turn does nothing", () => {
    const event = { type: "transcription_failed", turn_id: "t1", message: "deaf" } as const;

    for (const state of [idle, listening, confirming(c1), thinking]) {
        assertEquals(reduce(state, event), [state, []]);
    }

    assertEquals(reduce(transcribing, { ...event, turn_id: "t9" }), [transcribing, []]);
});

Deno.test("a failed transcription of the pending confirmation sends the error and stays", () => {
    const state = confirming(c1, c2);
    const failed = (confirmation_id: string): ConversationEvent => ({
        type: "transcription_failed",
        turn_id: "t1",
        message: "deaf",
        confirmation_id,
    });

    assertEquals(reduce(state, failed("c1")), [state, [speechError("t1", "deaf")]]);
    assertEquals(reduce(state, failed("c2")), [state, []]);
    assertEquals(reduce(confirming(c2), failed("c1")), [confirming(c2), []]);
    assertEquals(reduce(idle, failed("c1")), [idle, []]);
});
