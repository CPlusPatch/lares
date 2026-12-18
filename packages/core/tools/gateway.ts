import { z } from "zod";
import { getLogger } from "@logtape/logtape";
import { type EffectClass, toolManifest, type Verdict } from "@lares/protocol";
import { inLanguage } from "../language.ts";
import type { AuditEntry, AuditLog, AuditOutcome } from "./audit.ts";
import { defaultPolicy, type Policy, verdictFor } from "./policy.ts";
import type { Tool } from "./tool.ts";

const logger = getLogger(["lares", "tools"]);

/**
 * Who is calling and when to stop. Aborting `signal` ends the turn. `onSlow` is called once a
 * tool has run for the gateway's `slowToolMs`.
 */
export type CallContext = { turn_id: string; signal: AbortSignal; onSlow?: () => void };

/** A question for the user about a tool call. `question` words it in the turn's language. */
export type ConfirmRequest = {
    turn_id: string;
    tool: string;
    question: (language: string) => string;
    input: unknown;
};

/** Asks the user and resolves with their answer. */
export type Confirm = (request: ConfirmRequest, signal: AbortSignal) => Promise<boolean>;

const fallbackQuestion = (tool: string, language: string): string =>
    inLanguage({ en: `Should I use ${tool}?`, fr: `Dois-je utiliser ${tool}\u00a0?` }, language);

/** What a call gave back to the brain. */
export type ToolResult = { ok: true; text: string } | { ok: false; error: string };

/** Whether a call may go ahead. */
export type Authorization = { allowed: true } | { allowed: false; reason: string };

/** The one place tool calls go through. */
export type ToolGateway = {
    tools: readonly Tool[];
    call: (name: string, input: unknown, context: CallContext) => Promise<ToolResult>;
    authorize: (
        tool: { name: string; effect_class: EffectClass },
        input: unknown,
        context: CallContext,
    ) => Promise<Authorization>;
};

type Decision =
    | { allowed: true; entry: AuditEntry }
    | { allowed: false; reason: string; entry: AuditEntry };

/** Merges tool sources into one namespace and applies the policy, confirmation and audit. */
export const toolGateway = (options: {
    sources: readonly (readonly Tool[])[];
    policy?: Policy;
    audit: AuditLog;
    confirm: Confirm;
    /** Sees every call that reached the verdict step, `read` ones included. */
    onCall?: (entry: AuditEntry) => void;
    now?: () => Date;
    /** How long a tool runs before its call counts as slow. */
    slowToolMs?: number;
}): ToolGateway => {
    const policy = options.policy ?? defaultPolicy;
    const now = options.now ?? (() => new Date());
    const slowToolMs = options.slowToolMs ?? 1500;
    const byName = new Map<string, Tool>();

    for (const tool of options.sources.flat()) {
        const { input: _input, run: _run, question: _question, final: _final, ...manifest } = tool;
        const checked = toolManifest.safeParse(manifest);
        if (!checked.success) {
            throw new Error(`Invalid tool ${tool.name}: ${z.prettifyError(checked.error)}`);
        }
        if (byName.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
        byName.set(tool.name, tool);
    }

    const record = (entry: AuditEntry): void => {
        if (entry.effect_class !== "read") options.audit.record(entry);
        options.onCall?.(entry);
    };

    const decide = async (
        tool: { name: string; effect_class: EffectClass },
        input: unknown,
        context: CallContext,
        question: ConfirmRequest["question"],
    ): Promise<Decision> => {
        const verdict: Verdict = verdictFor(policy, tool.name, tool.effect_class);
        const entry: AuditEntry = {
            at: now().toISOString(),
            turn_id: context.turn_id,
            tool: tool.name,
            effect_class: tool.effect_class,
            input,
            verdict,
            outcome: "allowed",
        };

        if (verdict === "deny") {
            entry.outcome = "denied";
            return { allowed: false, reason: `${tool.name} is not allowed`, entry };
        }
        if (verdict === "confirm") {
            let approved: boolean;
            try {
                approved = await options.confirm(
                    { turn_id: context.turn_id, tool: tool.name, question, input },
                    context.signal,
                );
                context.signal.throwIfAborted();
            } catch (error) {
                if (!context.signal.aborted) throw error;

                entry.outcome = "aborted";
                record(entry);
                throw context.signal.reason;
            }
            entry.approved = approved;
            if (!approved) {
                entry.outcome = "declined";
                return { allowed: false, reason: "The user declined", entry };
            }
        }

        return { allowed: true, entry };
    };

    const execute = async (
        tool: Tool,
        input: Record<string, unknown>,
        context: CallContext,
    ): Promise<{ outcome: AuditOutcome; result: ToolResult; error?: string }> => {
        const signal = AbortSignal.any([context.signal, AbortSignal.timeout(tool.timeout_ms)]);
        const stopped = Promise.withResolvers<never>();
        const onAbort = () => stopped.reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        const slow = context.onSlow && setTimeout(context.onSlow, slowToolMs);

        try {
            signal.throwIfAborted();

            const running = Promise.try(() =>
                tool.run(input, { signal, turn_id: context.turn_id })
            );
            // A late rejection after a timeout or abort has nobody left to report to.
            running.catch(() => {});

            const text = await Promise.race([running, stopped.promise]);
            return { outcome: "ok", result: { ok: true, text } };
        } catch (error) {
            if (context.signal.aborted) {
                return { outcome: "aborted", result: { ok: false, error: "Aborted" } };
            }
            if (signal.aborted) {
                const message = `${tool.name} timed out after ${tool.timeout_ms} ms`;
                return {
                    outcome: "timeout",
                    result: { ok: false, error: message },
                    error: message,
                };
            }
            const message = error instanceof Error ? error.message : String(error);
            logger.warn("Tool {tool} failed: {message}", { tool: tool.name, message });
            return { outcome: "error", result: { ok: false, error: message }, error: message };
        } finally {
            clearTimeout(slow);
            signal.removeEventListener("abort", onAbort);
        }
    };

    return {
        tools: [...byName.values()],

        call: async (name, input, context) => {
            context.signal.throwIfAborted();

            const tool = byName.get(name);
            if (!tool) return { ok: false, error: `Unknown tool: ${name}` };

            const parsed = tool.input.safeParse(input);
            if (!parsed.success) return { ok: false, error: z.prettifyError(parsed.error) };

            const question = (language: string) =>
                tool.question?.(parsed.data, language) ?? fallbackQuestion(name, language);
            const decision = await decide(tool, parsed.data, context, question);
            if (!decision.allowed) {
                record(decision.entry);
                return { ok: false, error: decision.reason };
            }

            const { outcome, result, error } = await execute(tool, parsed.data, context);
            record({ ...decision.entry, outcome, ...(error === undefined ? {} : { error }) });
            if (outcome === "aborted") throw context.signal.reason;

            return result;
        },

        authorize: async (tool, input, context) => {
            context.signal.throwIfAborted();

            const decision = await decide(
                tool,
                input,
                context,
                (language) => fallbackQuestion(tool.name, language),
            );
            record(decision.entry);

            return decision.allowed
                ? { allowed: true }
                : { allowed: false, reason: decision.reason };
        },
    };
};
