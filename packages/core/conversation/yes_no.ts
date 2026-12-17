import { barePhrase } from "./phrase.ts";

// Matching is whole-utterance on purpose: "yes but first tell me the weather" is not a yes.
const yesPhrases: ReadonlySet<string> = new Set([
    "yes",
    "yeah",
    "yep",
    "yup",
    "sure",
    "ok",
    "okay",
    "go ahead",
    "do it",
    "please do",
    "confirm",
    "confirmed",
    "approve",
    "affirmative",
    "of course",
    "oui",
    "ouais",
    "ouaip",
    "vas y",
    "allez y",
    "d accord",
    "bien sur",
    "confirme",
    "je confirme",
    "fais le",
    "faites le",
]);

const noPhrases: ReadonlySet<string> = new Set([
    "no",
    "nope",
    "nah",
    "don t",
    "do not",
    "don t do it",
    "cancel",
    "stop",
    "never mind",
    "nevermind",
    "deny",
    "negative",
    "no thanks",
    "non",
    "nan",
    "annule",
    "annuler",
    "laisse tomber",
    "surtout pas",
    "pas question",
    "ne le fais pas",
    "arrete",
    "non merci",
]);

/** Reads a typed or spoken answer as yes (`true`), no (`false`) or neither (`undefined`). */
export const parseYesNo = (text: string): boolean | undefined => {
    // A question is never an answer.
    if (text.includes("?")) return undefined;

    const bare = barePhrase(text);

    if (yesPhrases.has(bare)) return true;
    if (noPhrases.has(bare)) return false;

    return undefined;
};
