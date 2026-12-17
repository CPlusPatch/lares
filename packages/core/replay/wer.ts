import { levenshtein, normalise } from "../words.ts";

const wordsOf = (text: string): string[] =>
    text.split(/[\s-]+/).map(normalise).filter((word) => word !== "");

/**
 * The word errors of `heard` against `expected`, or against the closest of `also`, and the number
 * of words in that one.
 */
export const wordErrors = (
    expected: string,
    heard: string,
    also: readonly string[] = [],
): { errors: number; words: number } => {
    const heardWords = wordsOf(heard);

    return [expected, ...also]
        .map(wordsOf)
        .map((words) => ({ errors: levenshtein(words, heardWords), words: words.length }))
        .reduce((best, next) => next.errors < best.errors ? next : best);
};
