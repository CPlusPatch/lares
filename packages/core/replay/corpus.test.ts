import { assertEquals, assertRejects } from "@std/assert";
import { fileURLToPath } from "node:url";
import { encodeWav } from "../speech/wav.ts";
import { loadCorpus } from "./corpus.ts";

const wav = (rate = 16000, channels = 1): Uint8Array =>
    encodeWav({ rate, width: 2, channels }, [new Uint8Array(channels * 4).fill(3)]);

const reader = (files: Record<string, Uint8Array | string>) => (path: string) => {
    const file = files[path];

    return file === undefined
        ? Promise.reject(new Deno.errors.NotFound("no such file"))
        : Promise.resolve(typeof file === "string" ? new TextEncoder().encode(file) : file);
};

const toml = (extra = "", cases = '[[cases]]\nwav = "a.wav"\ntext = "hi"\n'): string =>
    `max_wer = 0.1\n${extra}\n${cases}`;

Deno.test("a corpus loads its cases with decoded audio and defaults", async () => {
    const corpus = await loadCorpus("/c", {
        readFile: reader({
            "/c/corpus.toml": toml(
                'wake_word = "hey_jarvis"',
                `[[cases]]
wav = "a.wav"
text = "remember milk"
also = ["remember the milk"]
answer = "yes.wav"

[[cases.tools]]
name = "remember"
verdict = "confirm"
approved = true
input = { text = "milk" }

[[cases]]
wav = "a.wav"
text = ""
`,
            ),
            "/c/a.wav": wav(),
            "/c/yes.wav": wav(),
        }),
    });

    assertEquals(corpus.max_wer, 0.1);
    assertEquals(corpus.wake_word, "hey_jarvis");
    assertEquals(corpus.cases.length, 2);
    assertEquals(corpus.cases[0].name, "a.wav");
    assertEquals(corpus.cases[0].pcm.length, 4);
    assertEquals(corpus.cases[0].answer?.length, 4);
    assertEquals(corpus.cases[0].also, ["remember the milk"]);
    assertEquals(corpus.cases[0].tools, [
        { name: "remember", verdict: "confirm", approved: true, input: { text: "milk" } },
    ]);
    assertEquals(corpus.cases[1].also, []);
    assertEquals(corpus.cases[1].tools, []);
    assertEquals(corpus.cases[1].answer, undefined);
});

Deno.test("the prompt lists are valid corpora once recorded", async () => {
    const readFile = (path: string) =>
        path.endsWith(".wav") ? Promise.resolve(wav()) : Deno.readFile(path);

    for (const language of ["en", "fr"]) {
        const dir = new URL(`../../../tests/replay/prompts/${language}`, import.meta.url);
        const { cases } = await loadCorpus(fileURLToPath(dir), { readFile });

        assertEquals(new Set(cases.map(({ name }) => name)).size, cases.length);
    }
});

Deno.test("an invalid corpus names corpus.toml", async () => {
    const files = { "/c/a.wav": wav() };
    const load = (text: string) =>
        loadCorpus("/c", { readFile: reader({ ...files, "/c/corpus.toml": text }) });

    await assertRejects(() => load(toml("bogus = 1")), Error, "/c/corpus.toml");
    await assertRejects(() => load("max_wer = 2\n"), Error, "/c/corpus.toml");
    await assertRejects(() => load("max_wer = 0.1\ncases = []\n"), Error, "/c/corpus.toml");
    await assertRejects(
        () =>
            load(
                toml(
                    "",
                    '[[cases]]\nwav = "a.wav"\ntext = "x"\n[[cases.tools]]\nname = "t"\nverdict = "maybe"\n',
                ),
            ),
        Error,
        "/c/corpus.toml",
    );
    await assertRejects(() => load("max_wer = ["), Error, "/c/corpus.toml");
});

Deno.test("a confirm tool needs approved, and an answer needs a confirm tool", async () => {
    const load = (rest: string) => {
        const text = toml("", `[[cases]]\nwav = "a.wav"\ntext = "x"\n${rest}\n`);

        return loadCorpus("/c", {
            readFile: reader({ "/c/corpus.toml": text, "/c/a.wav": wav() }),
        });
    };

    await assertRejects(
        () => load('tools = [{ name = "t", verdict = "confirm" }]'),
        Error,
        "Set `approved`",
    );
    await assertRejects(
        () => load('tools = [{ name = "t", verdict = "allow", approved = true }]'),
        Error,
        "Set `approved`",
    );
    await assertRejects(() => load('answer = "a.wav"'), Error, "`answer` needs");
});

Deno.test("a missing corpus or WAV names the file", async () => {
    await assertRejects(() => loadCorpus("/c", { readFile: reader({}) }), Error, "/c/corpus.toml");
    await assertRejects(
        () => loadCorpus("/c", { readFile: reader({ "/c/corpus.toml": toml() }) }),
        Error,
        "/c/a.wav",
    );
    await assertRejects(
        () =>
            loadCorpus("/c", {
                readFile: reader({
                    "/c/corpus.toml": toml(
                        "",
                        '[[cases]]\nwav = "a.wav"\ntext = ""\nanswer = "n.wav"\ntools = [{ name = "t", verdict = "confirm", approved = false }]\n',
                    ),
                    "/c/a.wav": wav(),
                }),
            }),
        Error,
        "/c/n.wav",
    );
});

Deno.test("a WAV that is not 16 kHz mono 16-bit, or not a WAV, names the file", async () => {
    const load = (file: Uint8Array) =>
        loadCorpus("/c", { readFile: reader({ "/c/corpus.toml": toml(), "/c/a.wav": file }) });

    await assertRejects(() => load(wav(44100)), Error, "/c/a.wav: must be 16 kHz mono 16-bit");
    await assertRejects(() => load(wav(16000, 2)), Error, "/c/a.wav: must be 16 kHz mono 16-bit");
    await assertRejects(
        () => load(new TextEncoder().encode("nope")),
        Error,
        "/c/a.wav: Invalid WAV",
    );
});

Deno.test("a case routes to the brain unless it says otherwise", async () => {
    const corpus = await loadCorpus("/c", {
        readFile: reader({
            "/c/corpus.toml": toml(
                "",
                '[[cases]]\nwav = "a.wav"\ntext = "hi"\n\n[[cases]]\nwav = "a.wav"\ntext = "stop"\nroute = "control"\n',
            ),
            "/c/a.wav": wav(),
        }),
    });

    assertEquals(corpus.cases.map(({ route }) => route), ["brain", "control"]);
});

Deno.test("the phrases of Home Assistant cases are collected, normalised, with their alternatives", async () => {
    const corpus = await loadCorpus("/c", {
        readFile: reader({
            "/c/corpus.toml": toml(
                "",
                `[[cases]]
wav = "a.wav"
text = "Turn on the fan, please."
also = ["Switch on the fan"]
route = "home_assistant"

[[cases]]
wav = "a.wav"
text = "Tell me a joke"
`,
            ),
            "/c/a.wav": wav(),
        }),
    });

    assertEquals(corpus.homeAssistantPhrases, ["turn on the fan", "switch on the fan"]);
});
