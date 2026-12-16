import { Command } from "@cliffy/command";
import { loadConfig } from "../config/load.ts";
import { setUpLogging } from "../log.ts";
import type { AudioFormat } from "../speech/audio.ts";
import { type SpeechConfig, type SpeechOptions, startService } from "../speech/services.ts";
import { transcribe } from "../speech/stt.ts";
import { decodeWav } from "../speech/wav.ts";
import { print } from "./output.ts";
import { runTask } from "./run.ts";
import { requireService } from "./speech_config.ts";

const frameMs = 100;

/** Splits `pcm` into frames of about 100 ms, each a whole number of samples. */
export const pcmFrames = async function* (
    pcm: Uint8Array,
    format: AudioFormat,
): AsyncGenerator<Uint8Array> {
    const frameBytes = Math.max(1, Math.floor(format.rate * frameMs / 1000)) * format.channels *
        format.width;

    for (let offset = 0; offset < pcm.length; offset += frameBytes) {
        yield pcm.subarray(offset, offset + frameBytes);
    }
};

/**
 * Reads the WAV at `path` and has the speech-to-text service in `config` transcribe it. The file is
 * checked before the service starts, and the service is stopped before this returns.
 */
export const transcribeFile = async (options: {
    path: string;
    config: SpeechConfig;
    signal?: AbortSignal;
    readFile?: (path: string) => Promise<Uint8Array>;
    speech?: SpeechOptions;
}): Promise<string> => {
    const { path, signal } = options;
    const service = requireService(options.config, "stt");

    let bytes: Uint8Array;
    try {
        bytes = await (options.readFile ?? Deno.readFile)(path);
    } catch (error) {
        throw new Error(`Can't read ${path}: ${(error as Error).message}`, { cause: error });
    }

    let wav: ReturnType<typeof decodeWav>;
    try {
        wav = decodeWav(bytes);
    } catch (error) {
        throw new Error(`${path}: ${(error as Error).message}`, { cause: error });
    }

    const stt = startService("stt", service, { ...options.speech, signal });

    try {
        await stt.ready;

        return await transcribe({
            uri: stt.uri,
            audio: pcmFrames(wav.pcm, wav.format),
            format: wav.format,
            signal,
        });
    } finally {
        await stt.close();
    }
};

/** `lares transcribe <wav>`: prints what the speech-to-text service hears in a WAV file. */
export const transcribeCommand = new Command()
    .description("Transcribe a 16-bit PCM WAV file with the configured speech-to-text service.")
    .arguments("<wav:string>")
    .option("--config <path:string>", "Config file. Defaults to $LARES_CONFIG, then the XDG path.")
    .action(async ({ config: path }, wav) => {
        await runTask(async (signal) => {
            const config = await loadConfig({ env: Deno.env.toObject(), path });

            await setUpLogging(config.log);
            print(`${await transcribeFile({ path: wav, config: config.speech, signal })}\n`);
        });
    });
