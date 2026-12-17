import { z } from "zod";
import { inLanguage } from "../language.ts";
import type { Note, NoteStore } from "../store/notes.ts";
import { defineTool, type Tool } from "./tool.ts";

/** The most notes that may be pinned. */
export const maxPinned = 20;

/** The most characters a pinned note may have. */
export const maxPinnedLength = 400;

const pinnedProblem = (
    notes: NoteStore,
    text: string,
    alreadyPinned: boolean,
): string | undefined => {
    if (text.length > maxPinnedLength) {
        return `A pinned note may have at most ${maxPinnedLength} characters. Nothing was saved. ` +
            "Shorten it, or save it unpinned.";
    }
    if (!alreadyPinned && notes.pinned().length >= maxPinned) {
        return `Nothing was saved. All ${maxPinned} places for pinned notes are taken. ` +
            "Tell the user, and suggest one pinned note to unpin or forget.";
    }
};

const rememberProblem = (
    notes: NoteStore,
    input: { text: string; pinned: boolean },
): string | undefined => input.pinned ? pinnedProblem(notes, input.text, false) : undefined;

const updateProblem = (
    notes: NoteStore,
    input: { id: number; text?: string; pinned?: boolean },
): string | undefined => {
    const note = notes.get(input.id);
    if (!note) return `No note #${input.id}`;

    const { text = note.text, pinned = note.pinned } = input;
    if (text === note.text && pinned === note.pinned) {
        return `Nothing to change: note #${note.id} is already like that. ` +
            "Give a new text, a new pinned value or both.";
    }

    return pinned ? pinnedProblem(notes, text, note.pinned) : undefined;
};

// French sets a no-break space inside « » and before `?`.
const guillemets = (text: string): string => `«\u00a0${text}\u00a0»`;

const updateQuestion = (
    note: Note | undefined,
    input: { id: number; text?: string; pinned?: boolean },
    language: string,
): string => {
    if (!note) {
        return inLanguage({
            en: `Should I change note #${input.id}?`,
            fr: `Dois-je changer la note n° ${input.id}\u00a0?`,
        }, language);
    }

    const retext = input.text !== undefined && input.text !== note.text;
    const pin = input.pinned !== undefined && input.pinned !== note.pinned;
    if (retext && pin) {
        return inLanguage({
            en: `Should I change that note to "${input.text}" and ${
                input.pinned ? "always keep it in mind" : "stop keeping it in mind all the time"
            }?`,
            fr: `Dois-je changer cette note en ${guillemets(input.text ?? "")} et ${
                input.pinned
                    ? "toujours la garder à l'esprit"
                    : "cesser de la garder constamment à l'esprit"
            }\u00a0?`,
        }, language);
    }
    if (pin) {
        return input.pinned
            ? inLanguage({
                en: `Should I always keep in mind "${note.text}"?`,
                fr: `Dois-je toujours garder à l'esprit ${guillemets(note.text)}\u00a0?`,
            }, language)
            : inLanguage({
                en: `Should I stop keeping "${note.text}" in mind all the time?`,
                fr: `Dois-je cesser de garder ${
                    guillemets(note.text)
                } constamment à l'esprit\u00a0?`,
            }, language);
    }

    const text = input.text ?? note.text;

    return inLanguage({
        en: `Should I change that note to "${text}"?`,
        fr: `Dois-je changer cette note en ${guillemets(text)}\u00a0?`,
    }, language);
};

/** Tools to save, change, search and delete the user's notes. */
export const memoryTools = (notes: NoteStore): Tool[] => [
    defineTool({
        name: "remember",
        description:
            "Saves a note. Use it when the user asks you to remember something, such as a fact " +
            "or a preference. Write the note as a short, self-contained sentence. A pinned note " +
            "is in every conversation, any other note is only found with recall. Before " +
            "pinning, check the pinned notes: one on the same topic is extended with update_note.",
        effect_class: "local_write",
        timeout_ms: 1000,
        input: z.strictObject({
            text: z.string().min(1).describe("The note to save."),
            pinned: z.boolean().describe(
                "True whenever the user says to always keep it in mind, whatever it is. Also true " +
                    "for a preference, how the user wants you to behave, or a standing fact about " +
                    "them or the household that should shape any conversation, such as a name, a " +
                    "diet, units or a language. Otherwise false, for anything only needed when " +
                    "asked about, such as where something is, codes, lists, dates or one-off facts.",
            ),
        }).superRefine((input, context) => {
            const problem = rememberProblem(notes, input);
            if (problem) context.addIssue({ code: "custom", message: problem });
        }),
        question: (input, language) =>
            input.pinned
                ? inLanguage({
                    en: `Should I always keep in mind "${input.text}"?`,
                    fr: `Dois-je toujours garder à l'esprit ${guillemets(input.text)}\u00a0?`,
                }, language)
                : inLanguage({
                    en: `Should I remember "${input.text}"?`,
                    fr: `Dois-je retenir ${guillemets(input.text)}\u00a0?`,
                }, language),
        run: (input) => {
            const problem = rememberProblem(notes, input);
            if (problem) return Promise.reject(new Error(problem));

            const note = notes.add(input.text, { pinned: input.pinned });

            return Promise.resolve(
                `Saved note #${note.id}.` +
                    (input.pinned ? " It applies to every conversation." : ""),
            );
        },
    }),
    defineTool({
        name: "update_note",
        description:
            "Changes a saved note. Use it to correct a note, to pin one so it applies to every " +
            "conversation, or to unpin one so it is only looked up. Give the text, pinned or both. " +
            "Find the number with recall first, or use one from the pinned notes.",
        effect_class: "local_write",
        timeout_ms: 1000,
        input: z.strictObject({
            id: z.number().int().positive().describe(
                "The note number, as shown by recall or in the pinned notes.",
            ),
            text: z.string().min(1).optional().describe("The new text of the note."),
            pinned: z.boolean().optional().describe(
                "True to pin the note, false to unpin it.",
            ),
        }).superRefine((input, context) => {
            const problem = updateProblem(notes, input);
            if (problem) context.addIssue({ code: "custom", message: problem });
        }),
        question: (input, language) => updateQuestion(notes.get(input.id), input, language),
        run: (input) => {
            const problem = updateProblem(notes, input);
            if (problem) return Promise.reject(new Error(problem));

            const note = notes.update(input.id, { text: input.text, pinned: input.pinned });
            if (!note) return Promise.reject(new Error(`No note #${input.id}`));

            return Promise.resolve(`Updated note #${note.id}.`);
        },
    }),
    defineTool({
        name: "recall",
        description:
            "Searches the saved notes. Use it when the user asks what you remember, or when " +
            "something they told you earlier could help. An empty query lists the newest notes.",
        effect_class: "read",
        timeout_ms: 1000,
        input: z.strictObject({
            query: z.string().describe("Words to look for. May be empty."),
            limit: z.number().int().min(1).max(20).default(5).describe(
                "The most notes to return.",
            ),
        }),
        run: (input) => {
            const found = notes.search(input.query, input.limit);
            const lines = found.map((note) =>
                `#${note.id} (${note.created_at.slice(0, 10)}${
                    note.pinned ? ", pinned" : ""
                }): ${note.text}`
            );

            return Promise.resolve(lines.length === 0 ? "No notes found." : lines.join("\n"));
        },
    }),
    defineTool({
        name: "forget",
        description:
            "Deletes a saved note by its number. Use it when the user asks you to forget " +
            "something. The number comes from recall or from the pinned notes in the prompt.",
        effect_class: "local_write",
        timeout_ms: 1000,
        input: z.strictObject({
            id: z.number().int().positive().describe(
                "The note number, as shown by recall or in the pinned notes.",
            ),
        }),
        question: (input, language) => {
            const note = notes.get(input.id);

            return note
                ? inLanguage({
                    en: `Should I forget "${note.text}"?`,
                    fr: `Dois-je oublier ${guillemets(note.text)}\u00a0?`,
                }, language)
                : inLanguage({
                    en: `Should I forget note #${input.id}?`,
                    fr: `Dois-je oublier la note n° ${input.id}\u00a0?`,
                }, language);
        },
        run: (input) => {
            if (!notes.remove(input.id)) return Promise.reject(new Error(`No note #${input.id}`));

            return Promise.resolve(`Forgot note #${input.id}.`);
        },
    }),
];
