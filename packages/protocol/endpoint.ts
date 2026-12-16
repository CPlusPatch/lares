import { z } from "zod";

/** The endpoint protocol version, sent in `hello` and `welcome`. */
export const protocolVersion = 1;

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

/** Every message an endpoint sends to the core. */
export const endpointMessage = z.discriminatedUnion("type", [
    hello,
    text,
    confirmationAnswer,
    cancel,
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

/** Every message the core sends to an endpoint. */
export const coreMessage = z.discriminatedUnion("type", [
    welcome,
    turnState,
    replyDelta,
    confirmationRequest,
    errorMessage,
]);
export type CoreMessage = z.infer<typeof coreMessage>;
