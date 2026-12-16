import { assertEquals } from "@std/assert";
import { parseYesNo } from "./yes_no.ts";

const cases: readonly (readonly [string, boolean | undefined])[] = [
    ["yes", true],
    ["Yeah", true],
    ["go ahead", true],
    ["please do", true],
    ["of course", true],
    ["oui", true],
    ["Oui !", true],
    ["D'accord.", true],
    ["Bien sûr", true],
    ["vas-y", true],
    ["OK, thanks", true],
    ["yes please", true],
    ["euh oui", true],
    ["uh, yeah", true],
    ["oui s'il te plaît", true],
    ["no", false],
    ["Nope.", false],
    ["don't", false],
    ["Don't do it!", false],
    ["never mind", false],
    ["no thanks", false],
    ["non", false],
    ["Non merci", false],
    ["Arrête", false],
    ["Laisse tomber", false],
    ["", undefined],
    ["   ", undefined],
    ["!!!", undefined],
    ["please", undefined],
    ["maybe", undefined],
    ["no idea", undefined],
    ["no idea what you mean", undefined],
    ["yes but wait", undefined],
    ["yes but first tell me the weather", undefined],
    ["what's the weather", undefined],
    ["Sure?", undefined],
    ["ok?", undefined],
    ["Yes?", undefined],
    ["non ?", undefined],
    ["c'est bon", undefined],
    ["c'est bon merci", undefined],
    ["sounds good", undefined],
];

for (const [text, expected] of cases) {
    Deno.test(`"${text}" parses as ${expected}`, () => {
        assertEquals(parseYesNo(text), expected);
    });
}
