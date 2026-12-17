const fillers =
    /^(?:(?:uh|um|euh|oh) )?(.+?)(?: (?:please|thanks|merci|s il te plait|s il vous plait))?$/;

const normalise = (text: string): string =>
    text
        .toLowerCase()
        .normalize("NFD")
        .replace(/\p{M}/gu, "")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();

/** An utterance as a bare phrase: lowercase, no accents or punctuation, no hesitation or politeness. */
export const barePhrase = (text: string): string => {
    const normalised = normalise(text);

    return fillers.exec(normalised)?.[1] ?? normalised;
};
