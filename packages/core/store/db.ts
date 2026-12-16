import { DatabaseSync } from "node:sqlite";

const migrations: readonly string[] = [
    `
    CREATE TABLE notes (
        id INTEGER PRIMARY KEY,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE notes_fts USING fts5(text, content='notes', content_rowid='id');

    CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
        INSERT INTO notes_fts(rowid, text) VALUES (new.id, new.text);
    END;

    CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, text) VALUES ('delete', old.id, old.text);
    END;

    CREATE TRIGGER notes_au AFTER UPDATE ON notes BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, text) VALUES ('delete', old.id, old.text);
        INSERT INTO notes_fts(rowid, text) VALUES (new.id, new.text);
    END;

    CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        effect_class TEXT NOT NULL,
        input TEXT NOT NULL,
        verdict TEXT NOT NULL,
        approved INTEGER,
        outcome TEXT NOT NULL,
        error TEXT
    );
    `,
    `
    CREATE TABLE conversations (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        last_used_at TEXT NOT NULL
    );

    CREATE INDEX conversations_latest ON conversations (owner, last_used_at);

    CREATE TABLE conversation_entries (
        id INTEGER PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations (id),
        uuid TEXT,
        type TEXT NOT NULL,
        entry TEXT NOT NULL,
        UNIQUE (conversation_id, uuid)
    );
    `,
    "ALTER TABLE notes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0",
];

/** Runs the migrations the database has not seen yet. Throws if the database is newer than the code. */
export const migrate = (db: DatabaseSync): void => {
    const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
    const current = row.user_version;
    if (current > migrations.length) {
        throw new Error(
            `Database schema version ${current} is newer than this code (${migrations.length})`,
        );
    }

    for (let index = current; index < migrations.length; index++) {
        db.exec("BEGIN");
        try {
            db.exec(migrations[index]);
            db.exec(`PRAGMA user_version = ${index + 1}`);
            db.exec("COMMIT");
        } catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }
};

/** Opens the SQLite database at `path` and brings its schema up to date. */
export const openDatabase = (path: string): DatabaseSync => {
    const db = new DatabaseSync(path);
    db.exec("PRAGMA foreign_keys = ON");
    if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
    migrate(db);

    return db;
};
