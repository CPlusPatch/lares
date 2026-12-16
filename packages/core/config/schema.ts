import { z } from "zod";
import { type JsonSchema, verdict } from "@lares/protocol";
import { defaultModels } from "../brain/brain.ts";

const brainTier = z.enum(["fast", "deep"]);

const classes = z.strictObject({
    read: verdict.optional(),
    local_write: verdict.optional(),
    external_write: verdict.optional(),
    egress: verdict.optional(),
    // Phase 1 has no speaker id, so destructive tools can't be allowed.
    destructive: z.literal("deny").optional(),
});

/** The config file: every section and key is optional, and defaults fill the gaps. */
export const configSchema = z.strictObject({
    log: z.strictObject({
        level: z.enum(["debug", "info", "warning", "error"]).default("info"),
        format: z.enum(["pretty", "json"]).optional(),
    }).prefault({}),
    store: z.strictObject({ path: z.string().optional() }).prefault({}),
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
