import type { DatabaseSync } from "node:sqlite";

/** A saved note. `created_at` is an ISO datetime. A pinned note is in every prompt, the rest are found with search. */
export type Note = { id: number; text: string; created_at: string; pinned: boolean };

/** Notes kept in SQLite, searchable by text. */
export type NoteStore = {
    add: (text: string, options?: { pinned?: boolean }) => Note;
    get: (id: number) => Note | undefined;
    search: (query: string, limit: number) => Note[];
    recent: (limit: number) => Note[];
    /** The pinned notes, oldest first. */
    pinned: () => Note[];
    /** Changes a note and keeps its id and date. Undefined when there is no such note. */
    update: (id: number, changes: { text?: string; pinned?: boolean }) => Note | undefined;
    remove: (id: number) => boolean;
};

type Row = Omit<Note, "pinned"> & { pinned: number };

const toNote = (row: Row): Note => ({ ...row, pinned: row.pinned === 1 });

/** Turns free text into an FTS5 query that matches any word and cannot be a syntax error. */
const ftsQuery = (query: string): string =>
    query.split(/\s+/).filter((token) => token !== "")
        .map((token) => `"${token.replaceAll('"', '""')}"`).join(" OR ");

/** A note store on `db`, which must be migrated. */
export const noteStore = (db: DatabaseSync, options: { now?: () => Date } = {}): NoteStore => {
    const now = options.now ?? (() => new Date());
    const insert = db.prepare(
        "INSERT INTO notes (text, created_at, pinned) VALUES (?, ?, ?) RETURNING *",
    );
    const select = db.prepare("SELECT * FROM notes WHERE id = ?");
    const match = db.prepare(
        `SELECT notes.* FROM notes_fts JOIN notes ON notes.id = notes_fts.rowid
        WHERE notes_fts MATCH ? ORDER BY bm25(notes_fts), notes.id DESC LIMIT ?`,
    );
    const latest = db.prepare("SELECT * FROM notes ORDER BY id DESC LIMIT ?");
    const pinned = db.prepare("SELECT * FROM notes WHERE pinned = 1 ORDER BY id");
    const change = db.prepare(
        "UPDATE notes SET text = coalesce(?, text), pinned = coalesce(?, pinned) WHERE id = ? RETURNING *",
    );
    const remove = db.prepare("DELETE FROM notes WHERE id = ?");

    const recent = (limit: number): Note[] => (latest.all(limit) as Row[]).map(toNote);

    return {
        add: (text, options) =>
            toNote(insert.get(text, now().toISOString(), options?.pinned ? 1 : 0) as Row),
        get: (id) => {
            const row = select.get(id) as Row | undefined;

            return row && toNote(row);
        },
        search: (query, limit) => {
            const fts = ftsQuery(query);

            return fts === "" ? recent(limit) : (match.all(fts, limit) as Row[]).map(toNote);
        },
        recent,
        pinned: () => (pinned.all() as Row[]).map(toNote),
        update: (id, changes) => {
            const pin = changes.pinned === undefined ? null : changes.pinned ? 1 : 0;
            const row = change.get(changes.text ?? null, pin, id) as Row | undefined;

            return row && toNote(row);
        },
        remove: (id) => remove.run(id).changes > 0,
    };
};
