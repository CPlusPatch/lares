import type { EffectClass, Verdict } from "@lares/protocol";

/**
 * How a call ended. `allowed` is an authorize-only call the gateway did not run itself.
 * `aborted` is a turn that ended during the confirmation or the run.
 */
export type AuditOutcome =
    | "ok"
    | "error"
    | "timeout"
    | "denied"
    | "declined"
    | "allowed"
    | "aborted";

/** One tool call that reached the verdict step. `at` is an ISO datetime. */
export type AuditEntry = {
    at: string;
    turn_id: string;
    tool: string;
    effect_class: EffectClass;
    input: unknown;
    verdict: Verdict;
    approved?: boolean;
    outcome: AuditOutcome;
    error?: string;
};

/** Where the gateway records calls. */
export type AuditLog = { record: (entry: AuditEntry) => void };

/** An audit log kept in memory. */
export const memoryAudit = (): AuditLog & { entries: () => readonly AuditEntry[] } => {
    const entries: AuditEntry[] = [];

    return {
        record: (entry) => {
            entries.push(entry);
        },
        entries: () => [...entries],
    };
};
