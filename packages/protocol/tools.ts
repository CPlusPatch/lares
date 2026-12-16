import { z } from "zod";

/** What a tool can do to the world. `egress` sends data off the machine. */
export const effectClass = z.enum([
    "read",
    "local_write",
    "external_write",
    "destructive",
    "egress",
]);
export type EffectClass = z.infer<typeof effectClass>;

/** What the gateway does with a tool call. */
export const verdict = z.enum(["allow", "confirm", "deny"]);
export type Verdict = z.infer<typeof verdict>;

/** What a tool declares about itself. */
export const toolManifest = z.strictObject({
    name: z.string().regex(/^[a-z][a-z0-9_]*$/),
    description: z.string().min(1),
    effect_class: effectClass,
    timeout_ms: z.number().int().positive(),
});
export type ToolManifest = z.infer<typeof toolManifest>;
