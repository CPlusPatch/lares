import type { CoreMessage } from "@lares/protocol";
import { assert, assertEquals, fail } from "@std/assert";
import type { Aside } from "../brain/conversations.ts";
import { fakeBrain } from "../brain/fake.ts";
import type { HomeAssistantConversation } from "../home_assistant/conversation.ts";
import { turnVoice } from "../speech/voice.ts";
import { conversationRunner, type Route } from "./runner.ts";
import type { Transcribe } from "./utterance.ts";

const until = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 1000 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert(condition(), "timed out waiting");
};

const doneOf = (sent: CoreMessage[], turn_id: string): CoreMessage | undefined =>
    sent.find((m) => m.type === "turn_state" && m.turn_id === turn_id && m.state === "done");

const replyOf = (sent: CoreMessage[], turn_id: string): string =>
    sent.flatMap((m) => m.type === "reply_delta" && m.turn_id === turn_id ? [m.text] : [])
        .join("");

type Asked = { text: string; language: string };

const setUp = (options: {
    answer?: (text: string) => string | undefined;
    transcribe?: Transcribe;
    minConfidence?: number;
    defaultLanguage?: string;
    keepingFails?: boolean;
} = {}) => {
    const sent: CoreMessage[] = [];
    const spoken: string[] = [];
    const prompts: string[] = [];
    const asked: Asked[] = [];
    const handled: Aside[] = [];
    const routes: Route[] = [];
    const ids = ["t1", "t2", "t3"];
    const defaultLanguage = options.defaultLanguage ?? "en";
    const ask: HomeAssistantConversation = ({ text, language }) => {
        asked.push({ text, language });

        return Promise.resolve(options.answer?.(text));
    };
    const runner = conversationRunner({
        send: (message) => sent.push(message),
        brain: () =>
            fakeBrain((turn) => {
                prompts.push(turn.prompt);

                return [`heard ${turn.prompt}`];
            }),
        voice: ({ turn_id, signal }) =>
            turnVoice({
                turn_id,
                signal,
                defaultLanguage,
                send: (message) => sent.push(message),
                sendAudio: () => {},
                synthesize: async function* (text) {
                    let said = "";

                    for await (const piece of text) said += piece;
                    spoken.push(said);

                    yield { audio: new Uint8Array([1, 2]), rate: 22_050, width: 2, channels: 1 };
                },
            }),
        tier: "fast",
        transcribe: options.transcribe ?? (() => Promise.reject(new Error("no speech"))),
        confirmationTimeoutMs: 60_000,
        defaultLanguage,
        speaker: false,
        homeAssistant: {
            ask,
            minConfidence: options.minConfidence ?? 0.5,
            handled: (exchange) => {
                if (options.keepingFails) throw new Error("database is locked");

                handled.push(exchange);
            },
        },
        onRoute: (route) => routes.push(route),
        newId: () => ids.shift() ?? fail("out of ids"),
    });

    return { runner, sent, spoken, prompts, asked, handled, routes };
};

const speak = (runner: ReturnType<typeof setUp>["runner"]) => {
    runner.wake();
    runner.audio(new Uint8Array([1, 2]));
    runner.endUtterance();
};

const hearing =
    (text: string, confidence?: number, language?: string): Transcribe => async (audio) => {
        for await (const _ of audio);

        return { text, confidence, language };
    };

Deno.test("a turn Home Assistant handles is answered with its speech and skips the brain", async () => {
    const { runner, sent, spoken, prompts, handled } = setUp({
        answer: () => "Turned off the light.",
    });

    runner.text("turn off the kitchen light");
    await until(() => doneOf(sent, "t1") !== undefined);

    assertEquals(replyOf(sent, "t1"), "Turned off the light.");
    assertEquals(spoken, ["Turned off the light."]);
    assertEquals(prompts, []);
    assertEquals(handled, [{ user: "turn off the kitchen light", reply: "Turned off the light." }]);
    assertEquals(doneOf(sent, "t1"), { type: "turn_state", turn_id: "t1", state: "done" });
});

Deno.test("a turn Home Assistant handled still ends done when keeping the exchange fails", async () => {
    const { runner, sent, prompts } = setUp({
        answer: () => "Turned off the light.",
        keepingFails: true,
    });

    runner.text("turn off the kitchen light");
    await until(() => doneOf(sent, "t1") !== undefined);

    assertEquals(replyOf(sent, "t1"), "Turned off the light.");
    assertEquals(prompts, []);
});

Deno.test("a turn Home Assistant passes on goes to the brain", async () => {
    const { runner, sent, prompts, asked, handled } = setUp();

    runner.text("tell me a joke");
    await until(() => doneOf(sent, "t1") !== undefined);

    assertEquals(asked.map((a) => a.text), ["tell me a joke"]);
    assertEquals(prompts, ["tell me a joke"]);
    assertEquals(replyOf(sent, "t1"), "heard tell me a joke");
    assertEquals(handled, []);
});

Deno.test("a spoken turn heard with low confidence skips Home Assistant", async () => {
    const { runner, sent, prompts, asked } = setUp({ transcribe: hearing("turn on the fan", 0.3) });

    speak(runner);
    await until(() => doneOf(sent, "t1") !== undefined);

    assertEquals(asked, []);
    assertEquals(prompts, ["turn on the fan"]);
});

Deno.test("a spoken turn heard at the minimum confidence is offered to Home Assistant", async () => {
    const { runner, sent, prompts, asked } = setUp({
        transcribe: hearing("turn on the fan", 0.5),
        answer: () => "Fan on.",
    });

    speak(runner);
    await until(() => doneOf(sent, "t1") !== undefined);

    assertEquals(asked.map((a) => a.text), ["turn on the fan"]);
    assertEquals(prompts, []);
});

Deno.test("a typed turn has no confidence and is offered", async () => {
    const { runner, sent, asked } = setUp({ minConfidence: 1 });

    runner.text("turn on the fan");
    await until(() => doneOf(sent, "t1") !== undefined);

    assertEquals(asked.length, 1);
});

Deno.test("Home Assistant gets the language of the turn", async () => {
    const typed = setUp({ defaultLanguage: "fr" });
    const spoken = setUp({ transcribe: hearing("éteins la lumière", 0.9, "fr") });

    typed.runner.text("allume la lumière");
    await until(() => doneOf(typed.sent, "t1") !== undefined);
    speak(spoken.runner);
    await until(() => doneOf(spoken.sent, "t1") !== undefined);

    assertEquals(typed.asked[0].language, "fr");
    assertEquals(spoken.asked[0].language, "fr");
});

Deno.test("repeat says Home Assistant's speech again", async () => {
    const { runner, sent, prompts, asked } = setUp({
        answer: (text) => text === "turn off the light" ? "Turned off the light." : undefined,
    });

    runner.text("turn off the light");
    await until(() => doneOf(sent, "t1") !== undefined);
    runner.text("repeat that");
    await until(() => doneOf(sent, "t2") !== undefined);

    assertEquals(replyOf(sent, "t2"), "Turned off the light.");
    assertEquals(asked.length, 1);
    assertEquals(prompts, []);
});

Deno.test("control words never reach Home Assistant", async () => {
    const { runner, sent, asked } = setUp({ answer: () => "Handled." });

    runner.text("stop");
    await until(() => doneOf(sent, "t1") !== undefined);
    runner.text("repeat");
    await until(() => doneOf(sent, "t2") !== undefined);

    assertEquals(asked, []);
});

Deno.test("a turn cancelled while Home Assistant answers is not spoken or recorded", async () => {
    const sent: CoreMessage[] = [];
    const handled: Aside[] = [];
    const prompts: string[] = [];
    const routes: string[] = [];
    let release: (speech: string) => void = () => {};
    const runner = conversationRunner({
        send: (message) => sent.push(message),
        brain: () =>
            fakeBrain((turn) => {
                prompts.push(turn.prompt);

                return ["unused"];
            }),
        tier: "fast",
        transcribe: () => Promise.reject(new Error("no speech")),
        confirmationTimeoutMs: 60_000,
        defaultLanguage: "en",
        speaker: false,
        homeAssistant: {
            ask: () => new Promise((resolve) => release = resolve),
            minConfidence: 0.5,
            handled: (exchange) => handled.push(exchange),
        },
        onRoute: (route) => routes.push(route),
        newId: () => "t1",
    });

    runner.text("turn off the light");
    await until(() => sent.length > 0);
    runner.cancel("t1");
    release("Turned off the light.");
    await new Promise((resolve) => setTimeout(resolve, 10));

    assertEquals(sent.some((m) => m.type === "reply_delta"), false);
    assertEquals(handled, []);
    assertEquals(prompts, []);
    assertEquals(routes, []);
});

Deno.test("each turn reports whether a control word, Home Assistant or the brain took it", async () => {
    const { runner, sent, routes } = setUp({
        answer: (text) => text === "turn on the fan" ? "Done." : undefined,
    });

    runner.text("stop");
    await until(() => doneOf(sent, "t1") !== undefined);
    runner.text("turn on the fan");
    await until(() => doneOf(sent, "t2") !== undefined);
    runner.text("tell me a joke");
    await until(() => doneOf(sent, "t3") !== undefined);

    assertEquals(routes, ["control", "home_assistant", "brain"]);
});
