import type { CoreMessage, TurnStateName } from "@lares/protocol";
import { parseYesNo } from "./yes_no.ts";

/** A confirmation waiting for the user. `expires_at` is an ISO datetime. */
export type PendingConfirmation = {
    confirmation_id: string;
    question: string;
    expires_at: string;
};

/** Where the conversation is. `pending[0]` is the confirmation being asked. */
export type ConversationState =
    | { phase: "idle" }
    | { phase: "listening" | "transcribing" | "thinking" | "replying"; turn_id: string }
    | { phase: "confirming"; turn_id: string; pending: readonly PendingConfirmation[] };

/** Something that happened. Ids and times come from the runner. */
export type ConversationEvent =
    | { type: "user_text"; turn_id: string; text: string }
    | { type: "wake"; turn_id: string }
    | { type: "utterance_end"; turn_id: string }
    | { type: "transcript"; turn_id: string; text: string; confirmation_id?: string }
    | { type: "transcription_failed"; turn_id: string; message: string; confirmation_id?: string }
    | { type: "brain_delta"; turn_id: string; text: string }
    | { type: "brain_done"; turn_id: string; ends_conversation?: boolean }
    | { type: "brain_failed"; turn_id: string; message: string }
    | {
        type: "confirmation_needed";
        turn_id: string;
        confirmation_id: string;
        question: string;
        expires_at: string;
    }
    | { type: "confirmation_answered"; confirmation_id: string; approved: boolean }
    | { type: "confirmation_expired"; confirmation_id: string }
    | { type: "cancel"; turn_id?: string };

/** Something for the runner to do. */
export type Effect =
    | { type: "send"; message: CoreMessage }
    | { type: "start_brain"; turn_id: string; prompt: string }
    | { type: "start_transcription"; turn_id: string; confirmation_id?: string }
    | { type: "abort_turn"; turn_id: string }
    | { type: "resolve_confirmation"; confirmation_id: string; approved: boolean }
    | { type: "start_confirmation_timer"; confirmation_id: string; expires_at: string }
    | { type: "clear_confirmation_timer"; confirmation_id: string };

type Result = readonly [ConversationState, readonly Effect[]];

/** The state before any turn. */
export const idle: ConversationState = { phase: "idle" };

const sendState = (turn_id: string, state: TurnStateName): Effect => ({
    type: "send",
    message: { type: "turn_state", turn_id, state },
});

const ask = (turn_id: string, c: PendingConfirmation): Effect => ({
    type: "send",
    message: {
        type: "confirmation_request",
        turn_id,
        confirmation_id: c.confirmation_id,
        question: c.question,
        expires_at: c.expires_at,
    },
});

const pendingOf = (state: ConversationState): readonly PendingConfirmation[] =>
    state.phase === "confirming" ? state.pending : [];

const clearTimers = (state: ConversationState): Effect[] =>
    pendingOf(state).map((c) => ({
        type: "clear_confirmation_timer",
        confirmation_id: c.confirmation_id,
    }));

const startTurn = (turn_id: string, prompt: string): Result => [
    { phase: "thinking", turn_id },
    [sendState(turn_id, "thinking"), { type: "start_brain", turn_id, prompt }],
];

type ActiveState = Exclude<ConversationState, { phase: "idle" }>;

const cancelTurn = (state: ActiveState): Result => [idle, [
    { type: "abort_turn", turn_id: state.turn_id },
    ...clearTimers(state),
    sendState(state.turn_id, "cancelled"),
]];

const startListening = (turn_id: string): Result => [
    { phase: "listening", turn_id },
    [sendState(turn_id, "listening"), { type: "start_transcription", turn_id }],
];

/** Cancels the current turn, if any, then starts the one `start` makes. */
const replaceTurn = (state: ConversationState, start: () => Result): Result => {
    if (state.phase === "idle") return start();

    const [, cancelled] = cancelTurn(state);
    const [next, started] = start();

    return [next, [...cancelled, ...started]];
};

/** Reads `text` as the answer to the confirmation being asked. */
const answerConfirmation = (
    state: Extract<ConversationState, { phase: "confirming" }>,
    text: string,
): Result => {
    const answer = parseYesNo(text);

    if (answer === undefined) return [state, [ask(state.turn_id, state.pending[0])]];

    return onConfirmationResult(state, state.pending[0].confirmation_id, answer, false);
};

const onUserText = (state: ConversationState, turn_id: string, text: string): Result => {
    if (state.phase === "confirming") return answerConfirmation(state, text);

    return replaceTurn(state, () => startTurn(turn_id, text));
};

const onWake = (state: ConversationState, turn_id: string): Result => {
    // The fresh id isn't used: the utterance answers the question of the turn that is waiting.
    if (state.phase === "confirming") {
        return [state, [{
            type: "start_transcription",
            turn_id: state.turn_id,
            confirmation_id: state.pending[0].confirmation_id,
        }]];
    }

    return replaceTurn(state, () => startListening(turn_id));
};

const onTranscript = (
    state: ConversationState,
    event: Extract<ConversationEvent, { type: "transcript" }>,
): Result => {
    const { turn_id, text, confirmation_id } = event;
    const message: Effect = { type: "send", message: { type: "transcript", turn_id, text } };
    const blank = text.trim() === "";

    if (confirmation_id === undefined) {
        if (state.phase !== "transcribing" || state.turn_id !== turn_id) return [state, []];

        if (blank) {
            return [idle, [message, { type: "abort_turn", turn_id }, sendState(turn_id, "done")]];
        }

        // The turn is already `thinking` for the endpoint.
        return [
            { phase: "thinking", turn_id },
            [message, { type: "start_brain", turn_id, prompt: text }],
        ];
    }

    if (state.phase !== "confirming" || state.pending[0].confirmation_id !== confirmation_id) {
        return [state, []];
    }
    if (blank) return [state, [message]];

    const [next, effects] = answerConfirmation(state, text);

    return [next, [message, ...effects]];
};

const onTranscriptionFailed = (
    state: ConversationState,
    event: Extract<ConversationEvent, { type: "transcription_failed" }>,
): Result => {
    const { turn_id, message, confirmation_id } = event;
    const error: Effect = {
        type: "send",
        message: { type: "error", code: "speech_unavailable", message, turn_id },
    };

    if (confirmation_id === undefined) {
        if (state.phase !== "transcribing" || state.turn_id !== turn_id) return [state, []];

        return [idle, [error, { type: "abort_turn", turn_id }, sendState(turn_id, "failed")]];
    }

    if (state.phase !== "confirming" || state.pending[0].confirmation_id !== confirmation_id) {
        return [state, []];
    }

    return [state, [error]];
};

const onDelta = (state: ActiveState, text: string): Result => {
    const delta: Effect = {
        type: "send",
        message: { type: "reply_delta", turn_id: state.turn_id, text },
    };
    if (state.phase !== "thinking") return [state, [delta]];

    return [
        { phase: "replying", turn_id: state.turn_id },
        [sendState(state.turn_id, "replying"), delta],
    ];
};

const onDone = (
    state: ConversationState,
    turn_id: string,
    ends_conversation: boolean | undefined,
): Result => [
    idle,
    [
        ...clearTimers(state),
        {
            type: "send",
            message: {
                type: "turn_state",
                turn_id,
                state: "done",
                ...(ends_conversation ? { ends_conversation: true as const } : {}),
            },
        },
    ],
];

const onFailed = (state: ConversationState, turn_id: string, message: string): Result => [
    idle,
    [
        ...clearTimers(state),
        {
            type: "send",
            message: { type: "error", code: "brain_unavailable", message, turn_id },
        },
        sendState(turn_id, "failed"),
    ],
];

const onConfirmationNeeded = (state: ActiveState, c: PendingConfirmation): Result => {
    const timer: Effect = {
        type: "start_confirmation_timer",
        confirmation_id: c.confirmation_id,
        expires_at: c.expires_at,
    };
    if (state.phase === "confirming") {
        if (state.pending.some((p) => p.confirmation_id === c.confirmation_id)) {
            return [state, []];
        }

        return [{ ...state, pending: [...state.pending, c] }, [timer]];
    }

    return [
        { phase: "confirming", turn_id: state.turn_id, pending: [c] },
        [timer, sendState(state.turn_id, "confirming"), ask(state.turn_id, c)],
    ];
};

const onConfirmationResult = (
    state: ConversationState,
    confirmation_id: string,
    approved: boolean,
    expired: boolean,
): Result => {
    if (state.phase !== "confirming") return [state, []];

    const index = state.pending.findIndex((c) => c.confirmation_id === confirmation_id);
    if (index === -1) return [state, []];

    const resolve: Effect = { type: "resolve_confirmation", confirmation_id, approved };
    if (index > 0) {
        if (!expired) return [state, []];

        return [{ ...state, pending: state.pending.filter((_, i) => i !== index) }, [resolve]];
    }

    const rest = state.pending.slice(1);
    const effects: Effect[] = expired
        ? [resolve]
        : [{ type: "clear_confirmation_timer", confirmation_id }, resolve];
    if (rest.length === 0) {
        return [
            { phase: "thinking", turn_id: state.turn_id },
            [...effects, sendState(state.turn_id, "thinking")],
        ];
    }

    return [{ ...state, pending: rest }, [...effects, ask(state.turn_id, rest[0])]];
};

/** The pure turn transition: the next state and what the runner must do. */
export const reduce = (state: ConversationState, event: ConversationEvent): Result => {
    if (event.type === "user_text") return onUserText(state, event.turn_id, event.text);
    if (event.type === "wake") return onWake(state, event.turn_id);
    if (event.type === "transcript") return onTranscript(state, event);
    if (event.type === "transcription_failed") return onTranscriptionFailed(state, event);

    if (event.type === "confirmation_answered") {
        return onConfirmationResult(state, event.confirmation_id, event.approved, false);
    }
    if (event.type === "confirmation_expired") {
        return onConfirmationResult(state, event.confirmation_id, false, true);
    }

    if (state.phase === "idle") return [state, []];
    if (event.turn_id !== undefined && event.turn_id !== state.turn_id) return [state, []];

    switch (event.type) {
        case "utterance_end":
            if (state.phase !== "listening") return [state, []];

            return [
                { phase: "transcribing", turn_id: state.turn_id },
                [sendState(state.turn_id, "thinking")],
            ];
        case "brain_delta":
            return onDelta(state, event.text);
        case "brain_done":
            return onDone(state, state.turn_id, event.ends_conversation);
        case "brain_failed":
            return onFailed(state, state.turn_id, event.message);
        case "confirmation_needed":
            return onConfirmationNeeded(state, {
                confirmation_id: event.confirmation_id,
                question: event.question,
                expires_at: event.expires_at,
            });
        case "cancel":
            return cancelTurn(state);
    }
};
