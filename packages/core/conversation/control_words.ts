import { barePhrase } from "./phrase.ts";

/** What a whole-utterance control word asks for. */
export type ControlWord = "stop" | "repeat" | "start_over" | "louder" | "quieter";

// Phrases of every language are matched whatever the turn's language.
const phrases: Readonly<Record<ControlWord, readonly string[]>> = {
    stop: [
        "stop",
        "stop it",
        "cancel",
        "cancel that",
        "never mind",
        "nevermind",
        "forget it",
        "be quiet",
        "arrete",
        "arrete toi",
        "annule",
        "annuler",
        "laisse tomber",
        "tais toi",
    ],
    repeat: [
        "repeat",
        "repeat that",
        "say that again",
        "say it again",
        "come again",
        "what did you say",
        "repete",
        "repete ca",
        "tu peux repeter",
        "redis le",
    ],
    start_over: [
        "start over",
        "let s start over",
        "new conversation",
        "start a new conversation",
        "fresh start",
        "on recommence",
        "recommencons",
        "nouvelle conversation",
    ],
    louder: [
        "louder",
        "speak up",
        "volume up",
        "turn it up",
        "turn the volume up",
        "plus fort",
        "parle plus fort",
        "monte le son",
        "monte le volume",
    ],
    quieter: [
        "quieter",
        "softer",
        "volume down",
        "turn it down",
        "turn the volume down",
        "moins fort",
        "parle moins fort",
        "baisse le son",
        "baisse le volume",
    ],
};

const byPhrase: ReadonlyMap<string, ControlWord> = new Map(
    Object.entries(phrases).flatMap(([word, list]) =>
        list.map((phrase) => [phrase, word as ControlWord] as const)
    ),
);

/** The control word `text` is as a whole, or `undefined`: "stop the music" is not one. */
export const controlWord = (text: string): ControlWord | undefined =>
    byPhrase.get(barePhrase(text));
