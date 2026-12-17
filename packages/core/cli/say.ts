import { Command } from "@cliffy/command";
import { loadConfig } from "../config/load.ts";
import { setUpLogging } from "../log.ts";
import type { AudioChunk } from "../speech/audio.ts";
import { type SpeechConfig, type SpeechOptions, startService } from "../speech/services.ts";
import { synthesize } from "../speech/tts.ts";
import { encodeWav } from "../speech/wav.ts";
import { runTask } from "./run.ts";
import { requireService } from "./speech_config.ts";

const once = async function* (text: string): AsyncGenerator<string> {
    yield text;
};

/** A WAV file of the audio in `chunks`. Throws if there is none or the chunks' formats differ. */
export const wavOfChunks = (chunks: readonly AudioChunk[]): Uint8Array => {
    const [first] = chunks;

    if (first === undefined || chunks.every((chunk) => chunk.audio.length === 0)) {
        throw new Error("The text-to-speech service sent no audio.");
    }

    const same = chunks.every((chunk) =>
        chunk.rate === first.rate && chunk.width === first.width &&
        chunk.channels === first.channels
    );
    if (!same) throw new Error("The text-to-speech service sent audio in different formats.");

    return encodeWav(first, chunks.map((chunk) => chunk.audio));
};

/**
 * Has the text-to-speech service in `config` say `text` and writes the audio to `out` as a WAV. The
 * service is stopped before this returns.
 */
export const sayToFile = async (options: {
    text: string;
    out: string;
    config: SpeechConfig;
    languages: readonly string[];
    signal?: AbortSignal;
    writeFile?: (path: string, data: Uint8Array) => Promise<void>;
    speech?: SpeechOptions;
}): Promise<void> => {
    const { text, out, signal } = options;
    const service = requireService(options.config, "tts");

    if (text.trim() === "") throw new Error("There's no text to say.");

    const tts = startService("tts", service, options.languages, { ...options.speech, signal });
    let wav: Uint8Array;

    try {
        await tts.ready;
        wav = wavOfChunks(
            await Array.fromAsync(synthesize({ uri: tts.uri, text: once(text), signal })),
        );
    } finally {
        await tts.close();
    }

    try {
        await (options.writeFile ?? Deno.writeFile)(out, wav);
    } catch (error) {
        throw new Error(`Can't write ${out}: ${(error as Error).message}`, { cause: error });
    }
};

/** `lares say <text> --out <wav>`: has the text-to-speech service say `text` into a WAV file. */
export const sayCommand = new Command()
    .description("Make a WAV file of some text with the configured text-to-speech service.")
    .arguments("<text:string>")
    .option("--out <path:string>", "The WAV file to write.", { required: true })
    .option("--config <path:string>", "Config file. Defaults to $LARES_CONFIG, then the XDG path.")
    .action(async ({ config: path, out }, text) => {
        await runTask(async (signal) => {
            const config = await loadConfig({ env: Deno.env.toObject(), path });

            await setUpLogging(config.log);
            await sayToFile({
                text,
                out,
                config: config.speech,
                languages: config.assistant.languages,
                signal,
            });
        });
    });
