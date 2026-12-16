import type { DatabaseSync } from "node:sqlite";

/** A saved note. `created_at` is an ISO datetime. */
export type Note = { id: number; text: string; created_at: string };

/** Notes kept in SQLite, searchable by text. */
export type NoteStore = {
    add: (text: string) => Note;
    get: (id: number) => Note | undefined;
    search: (query: string, limit: number) => Note[];
    recent: (limit: number) => Note[];
    remove: (id: number) => boolean;
};

/** Turns free text into an FTS5 query that matches any word and cannot be a syntax error. */
const ftsQuery = (query: string): string =>
    query.split(/\s+/).filter((token) => token !== "")
        .map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ");

/** A note store on `db`, which must be migrated. */
export const noteStore = (db: DatabaseSync, options: { now?: () => Date } = {}): NoteStore => {
    const now = options.now ?? (() => new Date());
    const insert = db.prepare("INSERT INTO notes (text, created_at) VALUES (?, ?) RETURNING *");
    const select = db.prepare("SELECT * FROM notes WHERE id = ?");
    const match = db.prepare(
        `SELECT notes.* FROM notes_fts JOIN notes ON notes.id = notes_fts.rowid
        WHERE notes_fts MATCH ? ORDER BY bm25(notes_fts), notes.id DESC LIMIT ?`,
    );
    const latest = db.prepare("SELECT * FROM notes ORDER BY id DESC LIMIT ?");
    const remove = db.prepare("DELETE FROM notes WHERE id = ?");

    const recent = (limit: number): Note[] => latest.all(limit) as Note[];

    return {
        add: (text) => insert.get(text, now().toISOString()) as Note,
        get: (id) => select.get(id) as Note | undefined,
        search: (query, limit) => {
            const fts = ftsQuery(query);

            return fts === "" ? recent(limit) : match.all(fts, limit) as Note[];
        },
        recent,
        remove: (id) => remove.run(id).changes > 0,
    };
};
