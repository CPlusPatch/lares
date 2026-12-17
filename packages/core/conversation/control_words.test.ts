import { assertEquals } from "@std/assert";
import { type ControlWord, controlWord } from "./control_words.ts";

const cases: readonly (readonly [string, ControlWord | undefined])[] = [
    ["Stop.", "stop"],
    ["Cancel that.", "stop"],
    ["never mind", "stop"],
    ["Arrête.", "stop"],
    ["Tais-toi !", "stop"],
    ["Laisse tomber", "stop"],
    ["Répète, s'il te plaît.", "repeat"],
    ["Repeat that please", "repeat"],
    ["Say that again?", "repeat"],
    ["Tu peux répéter", "repeat"],
    ["Start over", "start_over"],
    ["Let's start over.", "start_over"],
    ["On recommence !", "start_over"],
    ["Nouvelle conversation", "start_over"],
    ["Louder", "louder"],
    ["Plus fort.", "louder"],
    ["Monte le son", "louder"],
    ["Quieter, please", "quieter"],
    ["Moins fort", "quieter"],
    ["Baisse le volume", "quieter"],
    ["stop the music", undefined],
    ["Why?", undefined],
    ["cancel my meeting", undefined],
    ["repeat after me", undefined],
    ["", undefined],
    ["!!!", undefined],
];

for (const [text, expected] of cases) {
    Deno.test(`"${text}" is ${expected ?? "no control word"}`, () => {
        assertEquals(controlWord(text), expected);
    });
}
