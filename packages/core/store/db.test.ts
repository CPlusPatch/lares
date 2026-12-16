import { assertEquals, assertThrows } from "@std/assert";
import { migrate, openDatabase } from "./db.ts";

const version = (db: ReturnType<typeof openDatabase>) =>
    (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;

Deno.test("a fresh database is migrated to version 2 with its tables", () => {
    const db = openDatabase(":memory:");
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
        .map((row) => row.name);

    assertEquals(version(db), 2);
    for (
        const name of ["notes", "notes_fts", "audit_log", "conversations", "conversation_entries"]
    ) {
        assertEquals(names.includes(name), true, name);
    }
});

Deno.test("migrating again is a no-op", () => {
    const db = openDatabase(":memory:");
    db.prepare("INSERT INTO notes (text, created_at) VALUES ('a', 'x')").run();

    migrate(db);

    assertEquals(version(db), 2);
    assertEquals(db.prepare("SELECT count(*) AS n FROM notes").get(), { n: 1 });
});

Deno.test("a database with a newer version throws", () => {
    const db = openDatabase(":memory:");
    db.exec("PRAGMA user_version = 99");

    assertThrows(() => migrate(db), Error, "newer");
});
