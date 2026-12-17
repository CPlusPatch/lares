import type { DatabaseSync } from "node:sqlite";
import type { SessionStore, SessionStoreEntry } from "@anthropic-ai/claude-agent-sdk";

/** The conversation a turn belongs to. `resumes` is true when it has earlier turns to continue. */
export type CurrentConversation = { id: string; resumes: boolean };

/** Brain conversations kept in SQLite, one transcript per conversation. */
export type ConversationStore = {
    /**
     * The conversation `owner` continues: the latest one if it was used less than `idleMs` ago and
     * has a user message, else a new one. A latest conversation with no entries at all is reused.
     */
    current: (owner: string) => CurrentConversation;
    /** Starts a new conversation for `owner`, which later turns continue. */
    startNew: (owner: string) => void;
    /** Holds the transcripts the Agent SDK writes. The conversation id is the SDK session id. */
    sessionStore: SessionStore;
};

type LatestRow = { id: string; last_used_at: string; has_user: number; has_any: number };

/** A conversation store on `db`, which must be migrated. Old conversations are kept. */
export const conversationStore = (
    db: DatabaseSync,
    options: { idleMs: number; now?: () => Date },
): ConversationStore => {
    const now = options.now ?? (() => new Date());
    const latest = db.prepare(
        `SELECT id, last_used_at, EXISTS (
            SELECT 1 FROM conversation_entries WHERE conversation_id = conversations.id AND type = 'user'
        ) AS has_user,
        EXISTS (
            SELECT 1 FROM conversation_entries WHERE conversation_id = conversations.id
        ) AS has_any
        FROM conversations WHERE owner = ? ORDER BY last_used_at DESC, rowid DESC LIMIT 1`,
    );
    const insert = db.prepare(
        "INSERT INTO conversations (id, owner, last_used_at) VALUES (?, ?, ?)",
    );
    const touch = db.prepare("UPDATE conversations SET last_used_at = ? WHERE id = ?");
    const add = db.prepare(
        `INSERT INTO conversation_entries (conversation_id, uuid, type, entry) VALUES (?, ?, ?, ?)
        ON CONFLICT (conversation_id, uuid) DO NOTHING`,
    );
    const entries = db.prepare(
        "SELECT entry FROM conversation_entries WHERE conversation_id = ? ORDER BY id",
    );

    const save = (id: string, batch: SessionStoreEntry[]): void => {
        db.exec("BEGIN");
        try {
            for (const entry of batch) {
                add.run(id, entry.uuid ?? null, entry.type, JSON.stringify(entry));
            }

            touch.run(now().toISOString(), id);
            db.exec("COMMIT");
        } catch (error) {
            db.exec("ROLLBACK");

            throw error;
        }
    };

    return {
        current: (owner) => {
            const row = latest.get(owner) as LatestRow | undefined;
            const at = now();

            if (row?.has_user && at.getTime() - Date.parse(row.last_used_at) < options.idleMs) {
                return { id: row.id, resumes: true };
            }

            if (row && !row.has_any) {
                touch.run(at.toISOString(), row.id);

                return { id: row.id, resumes: false };
            }

            const id = crypto.randomUUID();
            insert.run(id, owner, at.toISOString());

            return { id, resumes: false };
        },

        startNew: (owner) => {
            const row = latest.get(owner) as LatestRow | undefined;

            // An empty latest conversation is already new.
            if (row && !row.has_any) return;

            insert.run(crypto.randomUUID(), owner, now().toISOString());
        },

        sessionStore: {
            append: (key, batch) =>
                Promise.try(() => {
                    // The brain has no subagents, so a subpath is not part of the main transcript.
                    if (key.subpath === undefined) save(key.sessionId, batch);
                }),

            load: (key) => {
                if (key.subpath !== undefined) return Promise.resolve(null);

                const rows = entries.all(key.sessionId) as { entry: string }[];

                return Promise.resolve(
                    rows.length === 0 ? null : rows.map((row) => JSON.parse(row.entry)),
                );
            },
        },
    };
};
