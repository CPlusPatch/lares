import { z } from "zod";
import { effectClass, type JsonSchema, verdict } from "@lares/protocol";
import { defaultModels } from "../brain/brain.ts";
import { parseServiceUri } from "../speech/uri.ts";

const brainTier = z.enum(["fast", "deep"]);

const classes = z.strictObject({
    read: verdict.optional(),
    local_write: verdict.optional(),
    external_write: verdict.optional(),
    egress: verdict.optional(),
    // Phase 1 has no speaker id, so destructive tools can't be allowed.
    destructive: z.literal("deny").optional(),
});

// Exactly one of `command` and `uri` is set. A refinement keeps the JSON Schema a plain object.
const speechService = z.strictObject({
    command: z.array(z.string().min(1)).min(1).optional(),
    uri: z.string().optional(),
}).superRefine((service, context) => {
    if ((service.command === undefined) === (service.uri === undefined)) {
        context.addIssue({
            code: "custom",
            message: service.command === undefined
                ? "Set either `command` or `uri`."
                : "Set either `command` or `uri`, not both.",
        });
    }

    if (service.uri === undefined) return;

    try {
        parseServiceUri(service.uri);
    } catch (error) {
        context.addIssue({ code: "custom", path: ["uri"], message: (error as Error).message });
    }
});

// `url` and `token_file` are set together. A refinement keeps the JSON Schema a plain object.
const homeAssistant = z.strictObject({
    url: z.url().optional(),
    token_file: z.string().min(1).optional(),
    agent_id: z.string().min(1).default("conversation.home_assistant"),
    // Environment variables are strings, so "true" and "false" count too. Unlike a union with
    // `z.stringbool()`, this keeps the default and the boolean type in the JSON Schema.
    fast_path: z.preprocess(
        (value) => value === "true" ? true : value === "false" ? false : value,
        z.boolean().default(true),
    ),
    min_confidence: z.coerce.number().min(0).max(1).default(0.5),
}).superRefine((section, context) => {
    if ((section.url === undefined) === (section.token_file === undefined)) return;

    context.addIssue({
        code: "custom",
        message: section.url === undefined
            ? "Set `url` too: `token_file` needs it."
            : "Set `token_file` too: `url` needs it.",
    });
});

// A server's name prefixes its tools' names, so it follows the tool name rule.
const toolServer = z.strictObject({
    command: z.array(z.string().min(1)).min(1),
    // Names of core environment variables to pass on, on top of the SDK's default subset.
    env: z.array(z.string().min(1)).default([]),
    effect_class: effectClass.optional(),
    // At most 10 minutes.
    timeout_s: z.coerce.number().int().positive().max(600).default(30),
    // Keyed by the server's own tool names.
    tools: z.record(
        z.string().min(1),
        z.strictObject({
            effect_class: effectClass.optional(),
            timeout_s: z.coerce.number().int().positive().max(600).optional(),
        }),
    ).default({}),
});

/** The config file: every section and key is optional, and defaults fill the gaps. */
export const configSchema = z.strictObject({
    log: z.strictObject({
        level: z.enum(["debug", "info", "warning", "error"]).default("info"),
        format: z.enum(["pretty", "json"]).optional(),
    }).prefault({}),
    assistant: z.strictObject({
        name: z.string().trim().min(1).default("Lares"),
        // Language codes for the speech services. The first is their default.
        languages: z.array(z.string().regex(/^[a-z]{2,3}$/)).min(1)
            .refine((codes) => new Set(codes).size === codes.length, "Languages must be unique.")
            .default(["en"]),
    }).prefault({}),
    store: z.strictObject({ path: z.string().optional() }).prefault({}),
    conversation: z.strictObject({
        // "device" gives each device its own conversation, "house" one for all of them.
        scope: z.enum(["device", "house"]).default("device"),
        // At most a week.
        idle_timeout_min: z.coerce.number().int().positive().max(10_080).default(240),
    }).prefault({}),
    brain: z.strictObject({
        default_tier: brainTier.default("fast"),
        models: z.strictObject({
            fast: z.string().default(defaultModels.fast),
            deep: z.string().default(defaultModels.deep),
        }).prefault({}),
    }).prefault({}),
    confirmations: z.strictObject({
        // setTimeout clamps delays over 2^31 ms to 1 ms, so a larger timeout would expire at once.
        timeout_s: z.coerce.number().int().positive().max(86_400).default(30),
    }).prefault({}),
    policy: z.strictObject({
        classes: classes.prefault({}),
        tools: z.record(z.string(), verdict).prefault({}),
    }).prefault({}),
    endpoint: z.strictObject({
        host: z.string().default("127.0.0.1"),
        // 0 picks any free port.
        port: z.coerce.number().int().min(0).max(65535).default(7770),
        // The hash is stored, never the token, since secrets stay out of the config file.
        devices: z.record(
            z.string().min(1),
            z.strictObject({ token_sha256: z.string().regex(/^[0-9a-f]{64}$/) }),
        ).default({}),
    }).prefault({}),
    tools: z.strictObject({
        // No `_` in a server name, since tools are named `<server>_<tool>` and could clash.
        servers: z.record(z.string().regex(/^[a-z][a-z0-9]*$/), toolServer).default({}),
    }).prefault({}),
    // Without `url` and `token_file`, Home Assistant is not used.
    home_assistant: homeAssistant.prefault({}),
    // A missing service is off.
    speech: z.strictObject({
        stt: speechService.optional(),
        tts: speechService.optional(),
    }).prefault({}),
});

/** The config as parsed from a file and the environment. */
export type ParsedConfig = z.infer<typeof configSchema>;

/** The JSON Schema (draft 2020-12) of the config file, for editor autocomplete. */
export const configJsonSchema = (): JsonSchema => {
    const { $schema: _, ...schema } = z.toJSONSchema(configSchema, { io: "input" }) as JsonSchema;

    return {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        $id: "https://lares.invalid/schemas/config.json",
        title: "Lares config",
        ...schema,
    };
};
