import { getLogger } from "@logtape/logtape";
import type { ParsedConfig } from "../config/schema.ts";
import { describe } from "./describe.ts";
import { type SpeechProcess, startProcess } from "./process.ts";

/** The `speech` section of the config. */
export type SpeechConfig = ParsedConfig["speech"];

/** One service in the `speech` section: `command` or `uri`. */
export type ServiceConfig = NonNullable<SpeechConfig["stt"]>;

/** A speech service that is starting or running. */
export type SpeechService = {
    /** Where it listens. Empty if the process couldn't start. */
    readonly uri: string;
    /** Resolves once the service answers `describe` and does what it's for. Rejects if it can't. */
    readonly ready: Promise<void>;
};

/** The speech services the core started. */
export type Speech = {
    readonly stt?: SpeechService;
    readonly tts?: SpeechService;
    /** Stops the processes and removes their socket directories. Calling it again does nothing. */
    readonly close: () => Promise<void>;
};

/** Settings and test hooks for starting services. */
export type SpeechOptions = {
    /** Closes the services when it aborts. */
    signal?: AbortSignal;
    /** Milliseconds between connection attempts to a service the core started. */
    retryMs?: number;
    /** Milliseconds a connected service has to answer `describe`. */
    describeTimeoutMs?: number;
    /** Starts a service process. */
    start?: (options: { name: string; command: readonly string[] }) => SpeechProcess;
};

/** The two kinds of speech service. */
export type SpeechKind = "stt" | "tts";

const logger = getLogger(["lares", "speech"]);

/** What each kind of service is called in messages. */
export const speechNames: Record<SpeechKind, string> = {
    stt: "speech-to-text",
    tts: "text-to-speech",
};

const isUnavailable = (error: unknown): boolean =>
    (error as Error).cause instanceof Deno.errors.ConnectionRefused ||
    (error as Error).cause instanceof Deno.errors.NotFound;

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);

        const onAbort = (): void => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);

        signal.addEventListener("abort", onAbort, { once: true });
    });

const check = async (
    kind: SpeechKind,
    uri: string,
    signal: AbortSignal,
    timeoutMs: number,
): Promise<void> => {
    const timeout = new AbortController();
    const timer = setTimeout(
        () =>
            timeout.abort(
                new Error(
                    `The service at ${uri} didn't answer describe within ${timeoutMs / 1000} s.`,
                ),
            ),
        timeoutMs,
    );

    try {
        const info = await describe({ uri, signal: AbortSignal.any([signal, timeout.signal]) });

        if (kind === "stt" && !info.stt) {
            throw new Error(`The service at ${uri} doesn't offer speech-to-text.`);
        }
        if (kind === "tts" && !info.streamingTts) {
            throw new Error(
                `The service at ${uri} must support streaming synthesis for text-to-speech.`,
            );
        }
    } finally {
        clearTimeout(timer);
    }
};

/**
 * Starts the `kind` service from its config without waiting for it. A `command` is run by the core
 * with `--languages` added, and tried until it listens. A `uri` is tried once. `close` stops it and
 * is safe to repeat.
 */
export const startService = (
    kind: SpeechKind,
    service: ServiceConfig,
    languages: readonly string[],
    options: SpeechOptions = {},
): SpeechService & { readonly close: () => Promise<void> } => {
    const closed = new AbortController();
    const retryMs = options.retryMs ?? 100;
    const timeoutMs = options.describeTimeoutMs ?? 10_000;

    let uri = service.uri ?? "";
    let stop = (): Promise<void> => Promise.resolve();
    let wait = Promise.resolve();
    let signal = closed.signal;
    let retry = false;

    if (service.command !== undefined) {
        try {
            const process = (options.start ?? startProcess)({
                name: kind,
                command: [...service.command, "--languages", languages.join(",")],
            });
            const gone = new AbortController();

            uri = process.uri;
            stop = process.stop;
            retry = true;
            signal = AbortSignal.any([closed.signal, gone.signal]);
            void process.exited.then((outcome) =>
                gone.abort(new Error(`The ${speechNames[kind]} service ${outcome}.`))
            );
        } catch (error) {
            wait = Promise.reject(error);
        }
    }

    const ready = wait.then(async () => {
        for (;;) {
            try {
                return await check(kind, uri, signal, timeoutMs);
            } catch (error) {
                if (!retry || !isUnavailable(error)) throw error;

                await sleep(retryMs, signal);
            }
        }
    });

    // A caller that never awaits `ready` mustn't cause an unhandled rejection.
    ready.catch(() => {});

    let closing: Promise<void> | undefined;

    const close = (): Promise<void> =>
        closing ??= (() => {
            options.signal?.removeEventListener("abort", onAbort);
            closed.abort(new Error(`The ${speechNames[kind]} service was closed.`));

            return stop();
        })();

    const onAbort = (): void => {
        close().catch((error: unknown) => {
            logger.error("Stopping the {kind} service failed: {error}", { kind, error });
        });
    };

    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });

    return { uri, ready, close };
};

/**
 * Starts the configured services and returns at once. Check each `ready` to know when it works.
 * A service that is missing from `config` is off.
 */
export const startSpeech = (
    config: SpeechConfig,
    languages: readonly string[],
    options: SpeechOptions = {},
): Speech => {
    const stt = config.stt && startService("stt", config.stt, languages, options);
    const tts = config.tts && startService("tts", config.tts, languages, options);

    return {
        stt,
        tts,
        close: async () => {
            await Promise.all([stt?.close(), tts?.close()]);
        },
    };
};
