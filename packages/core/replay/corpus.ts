import { upstreamAudio, verdict } from "@lares/protocol";
import { parse } from "@std/toml";
import { join } from "node:path";
import { z } from "zod";
import { barePhrase } from "../conversation/phrase.ts";
import { decodeWav } from "../speech/wav.ts";

const toolSchema = z.strictObject({
    name: z.string().min(1),
    verdict,
    approved: z.boolean().optional(),
    input: z.record(z.string(), z.unknown()).default({}),
}).refine((tool) => (tool.verdict === "confirm") === (tool.approved !== undefined), {
    message: "Set `approved` when the verdict is confirm, and only then.",
});

const corpusSchema = z.strictObject({
    max_wer: z.number().min(0).max(1),
    wake_word: z.string().optional(),
    cases: z.array(
        z.strictObject({
            wav: z.string().min(1),
            text: z.string(),
            also: z.array(z.string()).default([]),
            route: z.enum(["brain", "control", "home_assistant"]).default("brain"),
            answer: z.string().min(1).optional(),
            tools: z.array(toolSchema).default([]),
        }).refine(
            ({ answer, tools }) =>
                answer === undefined || tools.some((tool) => tool.verdict === "confirm"),
            { message: "`answer` needs a tool whose verdict is confirm." },
        ),
    ).min(1),
});

/** A tool call a case expects. */
export type ExpectedTool = z.infer<typeof toolSchema>;

/** A case with its audio decoded. `name` is the WAV's file name. */
export type CorpusCase = {
    name: string;
    /** The upstream PCM of the WAV. */
    pcm: Uint8Array;
    /** The expected transcript, after wake phrase stripping. */
    text: string;
    /** Other transcripts that are right too, like numbers in words. */
    also: string[];
    /** The PCM of the WAV spoken when a confirmation is asked. */
    answer?: Uint8Array;
    tools: ExpectedTool[];
    /** Who should answer the turn. */
    route: "brain" | "control" | "home_assistant";
};

/**
 * A corpus: the WER it may reach, the wake word and its cases. `homeAssistantPhrases` are the bare
 * phrases of the cases routed to Home Assistant.
 */
export type Corpus = {
    max_wer: number;
    wake_word?: string;
    cases: CorpusCase[];
    homeAssistantPhrases: string[];
};

const withPath = async <T>(path: string, read: () => T | Promise<T>): Promise<T> => {
    try {
        return await read();
    } catch (error) {
        throw new Error(`${path}: ${(error as Error).message}`, { cause: error });
    }
};

/** Reads `path` as 16 kHz mono 16-bit PCM. */
const readPcm = async (
    path: string,
    readFile: (path: string) => Promise<Uint8Array>,
): Promise<Uint8Array> => {
    const bytes = await withPath(path, () => readFile(path));
    const { format, pcm } = await withPath(path, () => decodeWav(bytes));
    const { rate, width, channels } = upstreamAudio;

    if (format.rate !== rate || format.width !== width || format.channels !== channels) {
        throw new Error(
            `${path}: must be 16 kHz mono 16-bit, not ${format.rate} Hz with ${format.channels} ` +
                `channel(s) and ${format.width * 8}-bit samples.`,
        );
    }

    return pcm;
};

/**
 * Reads `corpus.toml` and the WAVs it names from `dir`. Any problem throws an `Error` that names
 * the file.
 */
export const loadCorpus = async (
    dir: string,
    options: { readFile?: (path: string) => Promise<Uint8Array> } = {},
): Promise<Corpus> => {
    const readFile = options.readFile ?? Deno.readFile;
    const path = join(dir, "corpus.toml");
    const text = new TextDecoder().decode(await withPath(path, () => readFile(path)));
    const tree = await withPath(path, () => parse(text));
    const result = corpusSchema.safeParse(tree);

    if (!result.success) {
        throw new Error(`Invalid corpus ${path}:\n${z.prettifyError(result.error)}`, {
            cause: result.error,
        });
    }

    const cases: CorpusCase[] = [];

    for (const { wav, answer, ...rest } of result.data.cases) {
        cases.push({
            ...rest,
            name: wav,
            pcm: await readPcm(join(dir, wav), readFile),
            answer: answer === undefined ? undefined : await readPcm(join(dir, answer), readFile),
        });
    }

    return {
        max_wer: result.data.max_wer,
        wake_word: result.data.wake_word,
        cases,
        homeAssistantPhrases: cases
            .filter(({ route }) => route === "home_assistant")
            .flatMap(({ text, also }) => [text, ...also].map(barePhrase)),
    };
};
