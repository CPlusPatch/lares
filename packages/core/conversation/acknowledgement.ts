import { inLanguage } from "../language.ts";

const lines = {
    en: [
        "One moment.",
        "Let me look into that.",
        "Allow me to check.",
        "I shall find out.",
        "Let me see.",
    ],
    fr: [
        "Un instant.",
        "Je regarde cela.",
        "Permettez-moi de vérifier.",
        "Je vais me renseigner.",
        "Voyons voir.",
    ],
};

/**
 * Picks a line in `language` to say before a slow tool, at random and never the same line twice in
 * a row.
 */
export const acknowledgements = (
    random: () => number = Math.random,
): (language: string) => string => {
    const last = new Map<string[], string>();

    return (language) => {
        const all = inLanguage(lines, language);
        const pool = all.filter((line) => line !== last.get(all));
        const line = pool[Math.floor(random() * pool.length)];

        last.set(all, line);

        return line;
    };
};
