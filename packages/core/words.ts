const marks = /\p{M}/gu;
const outerPunctuation = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

/** Lowercases `word` and removes its accents and the punctuation around it. */
export const normalise = (word: string): string =>
    word.toLowerCase().normalize("NFD").replace(marks, "").replace(outerPunctuation, "");

/** The edits (insert, delete, replace) that turn `a` into `b`, over characters or over words. */
export const levenshtein = (a: ArrayLike<string>, b: ArrayLike<string>): number => {
    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);

    for (let i = 1; i <= a.length; i++) {
        const row = [i];

        for (let j = 1; j <= b.length; j++) {
            row[j] = Math.min(
                previous[j] + 1,
                row[j - 1] + 1,
                previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
            );
        }
        previous = row;
    }

    return previous[b.length];
};
