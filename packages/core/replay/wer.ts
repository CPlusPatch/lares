import { levenshtein, normalise } from "../words.ts";

const wordsOf = (text: string): string[] =>
    text.split(/\s+/).map(normalise).filter((word) => word !== "");

/** The word errors of `heard` against `expected`, and the number of expected words. */
export const wordErrors = (
    expected: string,
    heard: string,
): { errors: number; words: number } => {
    const words = wordsOf(expected);

    return { errors: levenshtein(words, wordsOf(heard)), words: words.length };
};
