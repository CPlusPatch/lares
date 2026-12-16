import type { DatabaseSync } from "node:sqlite";
import type { AuditEntry, AuditLog } from "../tools/audit.ts";

type Row = Omit<AuditEntry, "input" | "approved" | "error"> & {
    input: string;
    approved: number | null;
    error: string | null;
};

/** An audit log kept in SQLite. `recent` lists the newest entries first. */
export const sqliteAudit = (
    db: DatabaseSync,
): AuditLog & { recent: (limit: number) => AuditEntry[] } => {
    const insert = db.prepare(
        `INSERT INTO audit_log
            (at, turn_id, tool, effect_class, input, verdict, approved, outcome, error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const latest = db.prepare(
        `SELECT at, turn_id, tool, effect_class, input, verdict, approved, outcome, error
        FROM audit_log ORDER BY id DESC LIMIT ?`,
    );

    return {
        record: (entry) => {
            insert.run(
                entry.at,
                entry.turn_id,
                entry.tool,
                entry.effect_class,
                JSON.stringify(entry.input ?? null),
                entry.verdict,
                entry.approved === undefined ? null : Number(entry.approved),
                entry.outcome,
                entry.error ?? null,
            );
        },
        recent: (limit) =>
            (latest.all(limit) as Row[]).map((row) => {
                const { approved, error, input, ...rest } = row;

                return {
                    ...rest,
                    input: JSON.parse(input),
                    ...(approved === null ? {} : { approved: approved === 1 }),
                    ...(error === null ? {} : { error }),
                };
            }),
    };
};
