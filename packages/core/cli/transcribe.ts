import { Command } from "@cliffy/command";
import { loadConfig } from "../config/load.ts";
import { setUpLogging } from "../log.ts";
import { pcmFrames } from "../speech/audio.ts";
import { type SpeechConfig, type SpeechOptions, startService } from "../speech/services.ts";
import { transcribe } from "../speech/stt.ts";
import { decodeWav } from "../speech/wav.ts";
import { print } from "./output.ts";
import { runTask } from "./run.ts";
import { requireService } from "./speech_config.ts";

/**
 * Reads the WAV at `path` and has the speech-to-text service in `config` transcribe it. The file is
 * checked before the service starts, and the service is stopped before this returns.
 */
export const transcribeFile = async (options: {
    path: string;
    config: SpeechConfig;
    languages: readonly string[];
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

    const stt = startService("stt", service, options.languages, { ...options.speech, signal });

    try {
        await stt.ready;

        const { text } = await transcribe({
            uri: stt.uri,
            audio: pcmFrames(wav.pcm, wav.format),
            format: wav.format,
            signal,
        });

        return text;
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
            print(`${await transcribeFile({
                path: wav,
                config: config.speech,
                languages: config.assistant.languages,
                signal,
            })}\n`);
        });
    });
