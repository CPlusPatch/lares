/**
 * @module
 * Binary WebSocket frames carry raw PCM with no header: after `wake` (endpoint to core) or
 * `audio_start` (core to endpoint) until the stream ends. One stream at a time per direction. A
 * turn can have several audio streams one after another, and its final `turn_state` also ends an
 * open stream, without `audio_stop`.
 *
 * An utterance becomes the turn's text. Once the turn leaves `listening`, the endpoint stops
 * sending audio, and frames still in flight are dropped. A `wake` while the turn is `confirming`
 * answers the question, and the turn stays `confirming`. The core ends an utterance after 60 s.
 */

import { z } from "zod";

/** The endpoint protocol version, sent in `hello` and `welcome`. */
export const protocolVersion = 1;

/** Upstream audio, from `wake` to `utterance_end`: 16 kHz mono s16le PCM. */
export const upstreamAudio = { rate: 16_000, width: 2, channels: 1 } as const;

/** Downstream audio: mono s16le PCM at the rate in `audio_start`. */
export const downstreamAudio = { width: 2, channels: 1 } as const;

const id = z.string().min(1);

/** How well an endpoint removes its own speaker output from the mic. */
export const echoCancellation = z.enum(["none", "basic", "good"]);
export type EchoCancellation = z.infer<typeof echoCancellation>;

/** What an endpoint can do, declared once in `hello`. */
export const capabilities = z.strictObject({
    text: z.boolean(),
    mic: z.boolean(),
    speaker: z.boolean(),
    screen: z.boolean(),
    wake_word: z.boolean(),
    echo_cancellation: echoCancellation,
});
export type Capabilities = z.infer<typeof capabilities>;

/** First message of a connection. */
export const hello = z.strictObject({
    type: z.literal("hello"),
    v: z.literal(protocolVersion),
    token: z.string().min(1),
    device: z.string().min(1),
    capabilities,
});
export type Hello = z.infer<typeof hello>;

/** A typed message from the user. Also carries typed answers to a confirmation. */
export const text = z.strictObject({
    type: z.literal("text"),
    text: z.string().min(1),
});
export type Text = z.infer<typeof text>;

/** A tapped answer to a `confirmation_request`. */
export const confirmationAnswer = z.strictObject({
    type: z.literal("confirmation_answer"),
    confirmation_id: id,
    approved: z.boolean(),
});
export type ConfirmationAnswer = z.infer<typeof confirmationAnswer>;

/** Stops a turn. Without `turn_id` it stops the current turn. */
export const cancel = z.strictObject({
    type: z.literal("cancel"),
    turn_id: id.optional(),
});
export type Cancel = z.infer<typeof cancel>;

/**
 * Opens an utterance. Audio frames follow, pre-roll first; `wake_word` is omitted for a follow-up.
 * Audio may start later, once the endpoint hears speech. `pre_roll_ms` is the most audio from
 * before the wake that it can hold.
 */
export const wake = z.strictObject({
    type: z.literal("wake"),
    pre_roll_ms: z.number().int().nonnegative(),
    wake_word: z.string().min(1).optional(),
});
export type Wake = z.infer<typeof wake>;

/** Ends the open utterance, because the endpoint's VAD heard silence. */
export const utteranceEnd = z.strictObject({
    type: z.literal("utterance_end"),
});
export type UtteranceEnd = z.infer<typeof utteranceEnd>;

/** Every message an endpoint sends to the core. */
export const endpointMessage = z.discriminatedUnion("type", [
    hello,
    text,
    confirmationAnswer,
    cancel,
    wake,
    utteranceEnd,
]);
export type EndpointMessage = z.infer<typeof endpointMessage>;

/** Answer to an accepted `hello`. */
export const welcome = z.strictObject({
    type: z.literal("welcome"),
    v: z.literal(protocolVersion),
    session_id: id,
});
export type Welcome = z.infer<typeof welcome>;

/** Where a turn is in its life. `done`, `cancelled` and `failed` are final. */
export const turnStateName = z.enum([
    "listening",
    "thinking",
    "replying",
    "confirming",
    "done",
    "cancelled",
    "failed",
]);
export type TurnStateName = z.infer<typeof turnStateName>;

/** A turn changed state. The core assigns `turn_id`. */
export const turnState = z.strictObject({
    type: z.literal("turn_state"),
    turn_id: id,
    state: turnStateName,
    /** Comes only with `done`: the endpoint should not listen for a follow-up. */
    ends_conversation: z.literal(true).optional(),
});
export type TurnState = z.infer<typeof turnState>;

/** A piece of the reply text, in order. */
export const replyDelta = z.strictObject({
    type: z.literal("reply_delta"),
    turn_id: id,
    text: z.string().min(1),
});
export type ReplyDelta = z.infer<typeof replyDelta>;

/** Asks the user to approve an action before the turn goes on. */
export const confirmationRequest = z.strictObject({
    type: z.literal("confirmation_request"),
    turn_id: id,
    confirmation_id: id,
    question: z.string().min(1),
    expires_at: z.iso.datetime(),
});
export type ConfirmationRequest = z.infer<typeof confirmationRequest>;

/** Why the core reports an error. */
export const errorCode = z.enum([
    "unauthorized",
    "unsupported_version",
    "bad_message",
    "brain_unavailable",
    "speech_unavailable",
    "internal",
]);
export type ErrorCode = z.infer<typeof errorCode>;

/** A failure. `turn_id` is set when it belongs to a turn. */
export const errorMessage = z.strictObject({
    type: z.literal("error"),
    code: errorCode,
    message: z.string(),
    turn_id: id.optional(),
});
export type ErrorMessage = z.infer<typeof errorMessage>;

/** What the core heard in the turn's utterance. Empty when nothing was heard. */
export const transcript = z.strictObject({
    type: z.literal("transcript"),
    turn_id: id,
    text: z.string(),
});
export type Transcript = z.infer<typeof transcript>;

/** The binary frames that follow are reply audio at `rate` Hz. A turn can have several streams. */
export const audioStart = z.strictObject({
    type: z.literal("audio_start"),
    turn_id: id,
    rate: z.number().int().positive(),
});
export type AudioStart = z.infer<typeof audioStart>;

/** The audio stream is complete. A final `turn_state` also ends an open stream, without this. */
export const audioStop = z.strictObject({
    type: z.literal("audio_stop"),
    turn_id: id,
});
export type AudioStop = z.infer<typeof audioStop>;

/** Asks the endpoint to step its own output volume up or down. */
export const volume = z.strictObject({
    type: z.literal("volume"),
    turn_id: id,
    change: z.enum(["up", "down"]),
});
export type Volume = z.infer<typeof volume>;

/** Every message the core sends to an endpoint. */
export const coreMessage = z.discriminatedUnion("type", [
    welcome,
    turnState,
    replyDelta,
    confirmationRequest,
    errorMessage,
    transcript,
    audioStart,
    audioStop,
    volume,
]);
export type CoreMessage = z.infer<typeof coreMessage>;
