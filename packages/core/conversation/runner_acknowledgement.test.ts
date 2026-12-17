import type { CoreMessage } from "@lares/protocol";
import { assert, assertEquals } from "@std/assert";
import type { Brain } from "../brain/brain.ts";
import { turnVoice } from "../speech/voice.ts";
import { conversationRunner } from "./runner.ts";

const until = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 1000 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert(condition(), "timed out waiting");
};

/** A brain that does what `script` says, given the turn's `onSlowTool`. */
const scripted = (
    script: (slow: () => void) => AsyncIterable<string>,
): () => Brain =>
() => ({ stream: (turn) => script(() => turn.onSlowTool?.()) });

const setUp = (brain: () => Brain, speaks = true, defaultLanguage = "en") => {
    const sent: CoreMessage[] = [];
    const spoken: string[] = [];
    const runner = conversationRunner({
        send: (message) => sent.push(message),
        brain,
        speaker: speaks,
        voice: speaks
            ? ({ turn_id, signal }) =>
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

                        yield {
                            audio: new Uint8Array([1, 2]),
                            rate: 22_050,
                            width: 2,
                            channels: 1,
                        };
                    },
                })
            : undefined,
        tier: "fast",
        transcribe: () => new Promise(() => {}),
        confirmationTimeoutMs: 60_000,
        defaultLanguage,
        newId: () => "t1",
    });

    return { runner, sent, spoken };
};

const done = (sent: CoreMessage[]): boolean =>
    sent.some((m) => m.type === "turn_state" && m.state === "done");

const deltas = (sent: CoreMessage[]): string[] =>
    sent.flatMap((m) => m.type === "reply_delta" ? [m.text] : []);

Deno.test("a slow tool before any text speaks a line, then the reply in another stream", async () => {
    const { runner, sent, spoken } = setUp(scripted(async function* (slow) {
        slow();
        yield "The answer.";
    }));

    runner.text("q");
    await until(() => done(sent));

    assertEquals(spoken.length, 2);
    assertEquals(spoken[1], "The answer.");
    assertEquals(deltas(sent), ["The answer."]);
    assertEquals(sent.filter((m) => m.type === "audio_start").length, 2);
});

Deno.test("two slow tools in a turn speak one line", async () => {
    const { runner, sent, spoken } = setUp(scripted(async function* (slow) {
        slow();
        slow();
        yield "Done.";
    }));

    runner.text("q");
    await until(() => done(sent));

    assertEquals(spoken.length, 2);
    assertEquals(spoken[1], "Done.");
});

Deno.test("a slow tool after text says no line but ends that stream", async () => {
    const { runner, sent, spoken } = setUp(scripted(async function* (slow) {
        yield "First.";
        slow();
        yield "Second.";
    }));

    runner.text("q");
    await until(() => done(sent));

    assertEquals(spoken, ["First.", "Second."]);
});

Deno.test("without a voice a slow tool sends nothing extra", async () => {
    const { runner, sent } = setUp(
        scripted(async function* (slow) {
            slow();
            yield "Hi.";
        }),
        false,
    );

    runner.text("q");
    await until(() => done(sent));

    assertEquals(sent.map((m) => m.type), [
        "turn_state",
        "turn_state",
        "reply_delta",
        "turn_state",
    ]);
});

Deno.test("the line before a slow tool comes in the default language", async () => {
    const { runner, sent, spoken } = setUp(
        scripted(async function* (slow) {
            slow();
            yield "La réponse.";
        }),
        true,
        "fr",
    );

    runner.text("q");
    await until(() => done(sent));

    assertEquals(spoken.length, 2);
    assert(
        [
            "Un instant.",
            "Je regarde cela.",
            "Permettez-moi de vérifier.",
            "Je vais me renseigner.",
            "Voyons voir.",
        ].includes(spoken[0]),
        spoken[0],
    );
});
