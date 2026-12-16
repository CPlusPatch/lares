import { z } from "zod";
import type { NoteStore } from "../store/notes.ts";
import { defineTool, type Tool } from "./tool.ts";

/** Tools to save, search and delete the user's notes. */
export const memoryTools = (notes: NoteStore): Tool[] => [
    defineTool({
        name: "remember",
        description:
            "Saves a note for later. Use it when the user asks you to remember something, " +
            "such as a fact, a preference or a reminder. Write the note as a short, self-contained sentence.",
        effect_class: "local_write",
        timeout_ms: 1000,
        input: z.strictObject({
            text: z.string().min(1).describe("The note to save."),
        }),
        question: (input) => `Should I remember "${input.text}"?`,
        run: (input) => Promise.resolve(`Saved note #${notes.add(input.text).id}.`),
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
                `#${note.id} (${note.created_at.slice(0, 10)}): ${note.text}`
            );

            return Promise.resolve(lines.length === 0 ? "No notes found." : lines.join("\n"));
        },
    }),
    defineTool({
        name: "forget",
        description:
            "Deletes a saved note by its number. Use it when the user asks you to forget " +
            "something. Find the number with recall first.",
        effect_class: "local_write",
        timeout_ms: 1000,
        input: z.strictObject({
            id: z.number().int().positive().describe("The note number, as shown by recall."),
        }),
        question: (input) => {
            const note = notes.get(input.id);

            return note ? `Should I forget "${note.text}"?` : `Should I forget note #${input.id}?`;
        },
        run: (input) => {
            if (!notes.remove(input.id)) return Promise.reject(new Error(`No note #${input.id}`));

            return Promise.resolve(`Forgot note #${input.id}.`);
        },
    }),
];
