import { levenshtein, normalise } from "../words.ts";

/**
 * Removes a wake phrase that leaked into the start of `text`, since the pre-roll holds the end of
 * it and speech-to-text mishears it. `wakeWord` is like "hey_jarvis", and its last word is the name.
 * A mishearing is within a third of the name's length in edits, or a suffix of the name.
 */
export const stripWakePhrase = (text: string, wakeWord: string): string => {
    const trimmed = text.trim();
    const words = wakeWord.split(/[\s_]+/).map(normalise).filter((word) => word !== "");
    const name = words.pop();
    if (name === undefined) return trimmed;

    const isName = (word: string): boolean =>
        levenshtein(word, name) <= Math.floor(name.length / 3) ||
        (word.length >= 3 && name.endsWith(word));

    const spoken = [...trimmed.matchAll(/\S+/gu)].slice(0, 2);

    for (const [index, match] of spoken.entries()) {
        const word = normalise(match[0]);

        if (isName(word)) {
            const end = match.index + match[0].length;

            return trimmed.slice(end).replace(/^[\s\p{P}]+/u, "").trimEnd();
        }

        // Only a short word or a word of the phrase can come before the name.
        if (index === 0 && word.length > 3 && !words.includes(word)) break;
    }

    return trimmed;
};
