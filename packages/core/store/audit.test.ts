import { assertEquals } from "@std/assert";
import type { AuditEntry } from "../tools/audit.ts";
import { openDatabase } from "./db.ts";
import { sqliteAudit } from "./audit.ts";

const entry = (overrides: Partial<AuditEntry> = {}): AuditEntry => ({
    at: "2026-12-16T13:05:00.000Z",
    turn_id: "t1",
    tool: "remember",
    effect_class: "local_write",
    input: { text: "milk" },
    verdict: "confirm",
    outcome: "ok",
    ...overrides,
});

Deno.test("an entry without approved or error round-trips", () => {
    const audit = sqliteAudit(openDatabase(":memory:"));
    const recorded = entry({ verdict: "allow" });

    audit.record(recorded);

    assertEquals(audit.recent(5), [recorded]);
});

Deno.test("an entry with approved and error round-trips", () => {
    const audit = sqliteAudit(openDatabase(":memory:"));
    const declined = entry({ approved: false, outcome: "declined" });
    const failed = entry({ approved: true, outcome: "error", error: "No note #4" });

    audit.record(declined);
    audit.record(failed);

    assertEquals(audit.recent(5), [failed, declined]);
});

Deno.test("recent is newest first and honours the limit", () => {
    const audit = sqliteAudit(openDatabase(":memory:"));
    audit.record(entry({ turn_id: "a" }));
    audit.record(entry({ turn_id: "b" }));
    audit.record(entry({ turn_id: "c" }));

    assertEquals(audit.recent(2).map((e) => e.turn_id), ["c", "b"]);
});
