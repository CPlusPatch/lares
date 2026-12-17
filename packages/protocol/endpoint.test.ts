import { assertEquals } from "@std/assert";
import { Validator } from "@cfworker/json-schema";
import type { z } from "zod";
import committed from "./schemas/endpoint_v1.json" with { type: "json" };
import { coreMessage, endpointMessage } from "./endpoint.ts";
import { endpointJsonSchema } from "./json_schema.ts";

const capabilities = {
    text: true,
    mic: false,
    speaker: true,
    screen: false,
    wake_word: false,
    echo_cancellation: "basic",
};

const endpointExamples: Record<string, unknown> = {
    hello: { type: "hello", v: 1, token: "secret", device: "kitchen", capabilities },
    text: { type: "text", text: "turn on the lights" },
    confirmation_answer: { type: "confirmation_answer", confirmation_id: "c1", approved: true },
    cancel: { type: "cancel", turn_id: "t1" },
    wake: { type: "wake", pre_roll_ms: 300, wake_word: "hey_lares" },
    "wake follow-up": { type: "wake", pre_roll_ms: 0 },
    utterance_end: { type: "utterance_end" },
};

const coreExamples: Record<string, unknown> = {
    welcome: { type: "welcome", v: 1, session_id: "s1" },
    turn_state: { type: "turn_state", turn_id: "t1", state: "thinking" },
    "turn_state done that ends the conversation": {
        type: "turn_state",
        turn_id: "t1",
        state: "done",
        ends_conversation: true,
    },
    reply_delta: { type: "reply_delta", turn_id: "t1", text: "Hello" },
    confirmation_request: {
        type: "confirmation_request",
        turn_id: "t1",
        confirmation_id: "c1",
        question: "Unlock the door?",
        expires_at: "2026-01-01T12:00:00Z",
    },
    error: { type: "error", code: "bad_message", message: "Unknown type", turn_id: "t1" },
    transcript: { type: "transcript", turn_id: "t1", text: "turn on the lights" },
    "transcript of nothing": { type: "transcript", turn_id: "t1", text: "" },
    audio_start: { type: "audio_start", turn_id: "t1", rate: 22_050 },
    audio_stop: { type: "audio_stop", turn_id: "t1" },
    volume: { type: "volume", turn_id: "t1", change: "up" },
};

type Direction = { schema: z.ZodType; def: string; examples: Record<string, unknown> };

const directions: Record<string, Direction> = {
    endpoint: { schema: endpointMessage, def: "endpoint_message", examples: endpointExamples },
    core: { schema: coreMessage, def: "core_message", examples: coreExamples },
};

const validator = (def: string): Validator =>
    new Validator(
        { ...committed, $ref: `#/$defs/${def}` } as ConstructorParameters<
            typeof Validator
        >[0],
    );

const wire = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

for (const [name, { schema, def, examples }] of Object.entries(directions)) {
    for (const [type, example] of Object.entries(examples)) {
        Deno.test(`${name} message ${type} is valid in zod and JSON Schema`, () => {
            const message = wire(example);

            const parsed = schema.safeParse(message);
            const result = validator(def).validate(message);

            assertEquals(parsed.success, true);
            assertEquals(parsed.data, example);
            assertEquals(result.valid, true, JSON.stringify(result.errors));
        });
    }
}

const invalid: [string, string, unknown][] = [
    ["hello with v 2", "endpoint", { ...endpointExamples.hello as object, v: 2 }],
    ["unknown type", "endpoint", { type: "shout", text: "hi" }],
    ["missing required field", "endpoint", { type: "text" }],
    ["empty required string", "endpoint", { type: "text", text: "" }],
    ["extra key", "endpoint", { type: "text", text: "hi", extra: 1 }],
    ["bad enum value", "core", { type: "turn_state", turn_id: "t1", state: "sleeping" }],
    [
        "turn_state with ends_conversation false",
        "core",
        { type: "turn_state", turn_id: "t1", state: "done", ends_conversation: false },
    ],
    ["core message sent as endpoint message", "endpoint", coreExamples.welcome],
    ["endpoint message sent as core message", "core", endpointExamples.text],
    [
        "non-datetime expires_at",
        "core",
        { ...coreExamples.confirmation_request as object, expires_at: "tomorrow" },
    ],
    ["wake with negative pre_roll_ms", "endpoint", { type: "wake", pre_roll_ms: -1 }],
    ["wake with fractional pre_roll_ms", "endpoint", { type: "wake", pre_roll_ms: 1.5 }],
    ["audio_start with rate 0", "core", { type: "audio_start", turn_id: "t1", rate: 0 }],
    ["utterance_end with extra key", "endpoint", { type: "utterance_end", extra: 1 }],
    ["audio_stop without turn_id", "core", { type: "audio_stop" }],
];

for (const [label, name, example] of invalid) {
    Deno.test(`${label} fails in zod and JSON Schema`, () => {
        const { schema, def } = directions[name];

        const parsed = schema.safeParse(example);
        const result = validator(def).validate(example);

        assertEquals(parsed.success, false);
        assertEquals(result.valid, false);
    });
}

Deno.test("committed JSON Schema is current", () => {
    assertEquals(
        committed,
        wire(endpointJsonSchema()),
        "schemas/endpoint_v1.json is stale, run `deno task schemas`",
    );
});
