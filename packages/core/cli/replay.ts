import { Command } from "@cliffy/command";
import { type Config, loadConfig } from "../config/load.ts";
import { setUpLogging } from "../log.ts";
import { loadCorpus } from "../replay/corpus.ts";
import { type CaseResult, playCase } from "../replay/play.ts";
import { formatReport } from "../replay/report.ts";
import { type SpeechOptions, startSpeech } from "../speech/services.ts";
import { print } from "./output.ts";
import { runTask } from "./run.ts";
import { requireService } from "./speech_config.ts";

/**
 * Plays the corpus in `dir` through a core with the configured speech services, prints the report
 * and throws if the replay failed. The corpus is checked before any service starts, and the
 * services are stopped before this returns.
 */
export const replayCorpus = async (options: {
    config: Config;
    dir: string;
    live: boolean;
    signal?: AbortSignal;
    readFile?: (path: string) => Promise<Uint8Array>;
    speech?: SpeechOptions;
    timeoutMs?: number;
    print?: (text: string) => void;
}): Promise<void> => {
    const { config, signal } = options;

    requireService(config.speech, "stt");

    const corpus = await loadCorpus(options.dir, { readFile: options.readFile });
    const speech = startSpeech(config.speech, config.assistant.languages, {
        ...options.speech,
        signal,
    });
    const results: CaseResult[] = [];

    try {
        const { stt, tts } = speech;

        await Promise.all([stt?.ready, tts?.ready]);

        for (const testCase of corpus.cases) {
            signal?.throwIfAborted();
            results.push(
                await playCase({
                    testCase,
                    config,
                    wakeWord: corpus.wake_word,
                    homeAssistantPhrases: corpus.homeAssistantPhrases,
                    stt,
                    tts,
                    live: options.live,
                    timeoutMs: options.timeoutMs,
                    signal,
                }),
            );
        }
    } finally {
        await speech.close();
    }

    const report = formatReport(results, corpus.max_wer);

    (options.print ?? print)(report.text);
    if (!report.passed) throw new Error("The replay failed.");
};

/** `lares replay [dir]`: plays a corpus of WAVs through the core and checks what it did. */
export const replayCommand = new Command()
    .description("Play a corpus of WAV files through the core and check transcripts and actions.")
    .arguments("[dir:string]")
    .option("--live", "Use the real brain instead of one that calls the expected tools.")
    .option("--config <path:string>", "Config file. Defaults to $LARES_CONFIG, then the XDG path.")
    .action(async ({ config: path, live }, dir = "tests/replay") => {
        await runTask(async (signal) => {
            const config = await loadConfig({ env: Deno.env.toObject(), path });

            await setUpLogging(config.log);
            await replayCorpus({ config, dir, live: live ?? false, signal });
        });
    });
