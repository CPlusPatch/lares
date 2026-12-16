import { assertEquals } from "@std/assert";
import { stripWakePhrase } from "./wake_phrase.ts";

const cases: [text: string, wakeWord: string, expected: string][] = [
    ["Hey Jarvis, turn on the lights", "hey_jarvis", "turn on the lights"],
    ["Jarvis. What time is it?", "hey_jarvis", "What time is it?"],
    ["Hey Javes what's the weather", "hey_jarvis", "what's the weather"],
    ["Et Jarvis, allume la lumière", "hey_jarvis", "allume la lumière"],
    ["Hé Jervis, il est quelle heure", "hey_jarvis", "il est quelle heure"],
    ["vis, turn it off", "hey_jarvis", "turn it off"],
    ["Hey Lares, Turn it off", "Hey Lares", "Turn it off"],
    ["hey lars open the door", "Hey Lares", "open the door"],
    ["  Jarvis  ", "hey_jarvis", ""],
    ["Hey Jarvis.", "hey_jarvis", ""],
    ["Hey, Jarvis!", "hey_jarvis", ""],
    ["Hey Jarvis", "hey_jarvis", ""],
    ["JARVIS turn it off", "hey_jarvis", "turn it off"],
    ["Hey Jarvis, do you know Jarvis?", "hey_jarvis", "do you know Jarvis?"],
    ["turn on the lights", "hey_jarvis", "turn on the lights"],
    ["Is it raining?", "hey_jarvis", "Is it raining?"],
    ["Hey there, turn on the lights", "hey_jarvis", "Hey there, turn on the lights"],
    ["Please ask Jarvis", "hey_jarvis", "Please ask Jarvis"],
    ["Tell Jarvis hello", "hey_jarvis", "Tell Jarvis hello"],
    ["  turn on the lights  ", "hey_jarvis", "turn on the lights"],
    ["", "hey_jarvis", ""],
    ["   ", "hey_jarvis", ""],
    ["Jarvis turn it off", "", "Jarvis turn it off"],
    ["Jarvis turn it off", "_", "Jarvis turn it off"],
];

for (const [text, wakeWord, expected] of cases) {
    Deno.test(`stripWakePhrase("${text}", "${wakeWord}") gives "${expected}"`, () => {
        assertEquals(stripWakePhrase(text, wakeWord), expected);
    });
}
