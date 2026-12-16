import type { EffectClass, Verdict } from "@lares/protocol";

/** What to do with a tool call, by effect class, with per-tool overrides by name. */
export type Policy = {
    classes: Readonly<Record<EffectClass, Verdict>>;
    tools: Readonly<Record<string, Verdict>>;
};

/** Destructive tools are denied until speaker identification exists, since the spec needs an identified speaker plus a yes. */
export const defaultPolicy: Policy = {
    classes: {
        read: "allow",
        local_write: "confirm",
        external_write: "confirm",
        destructive: "deny",
        egress: "confirm",
    },
    tools: { WebSearch: "allow", WebFetch: "allow" },
};

/** The verdict for a tool: its override if it has one, else its effect class's. Destructive tools are always denied. */
export const verdictFor = (policy: Policy, name: string, effect_class: EffectClass): Verdict =>
    effect_class === "destructive" ? "deny" : policy.tools[name] ?? policy.classes[effect_class];
