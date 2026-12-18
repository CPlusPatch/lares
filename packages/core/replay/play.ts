import { type CoreMessage, upstreamAudio } from "@lares/protocol";
import type { Config } from "../config/load.ts";
import { barePhrase } from "../conversation/phrase.ts";
import { createCore } from "../core.ts";
import type { ConversationSession, Route } from "../conversation/runner.ts";
import { pcmFrames } from "../speech/audio.ts";
import type { SpeechService } from "../speech/services.ts";
import type { AuditEntry } from "../tools/audit.ts";
import { actionProblem } from "./actions.ts";
import type { CorpusCase } from "./corpus.ts";
import { scriptedBrain } from "./scripted_brain.ts";
import { wordErrors } from "./wer.ts";

/** Milliseconds from the end of the first utterance. A stage that never happened is `undefined`. */
export type Latency = {
    transcript?: number;
    reply?: number;
    /** The very first audio frame, which may be an acknowledgement before a slow tool. */
    audio?: number;
    /** The first audio frame of a stream that started after the first reply text or confirmation. */
    replyAudio?: number;
};

/** What happened in one case. */
export type CaseResult = {
    name: string;
    expected: string;
    heard: string;
    errors: number;
    words: number;
    /** Whether the tool calls match the expected ones. */
    actionsRight: boolean;
    /** Why the case failed: wrong route or actions, a failed turn or a timeout. */
    problem?: string;
    latency: Latency;
};

const feed = async (session: ConversationSession, pcm: Uint8Array): Promise<void> => {
    for await (const frame of pcmFrames(pcm, upstreamAudio)) session.audio(frame);
};

/**
 * Plays `testCase` through a new core with an empty in-memory store. Without `live`, a scripted
 * brain calls the expected tools. A confirmation is answered with the case's answer WAV, or
 * declined when it has none. Home Assistant is a fake that handles `homeAssistantPhrases`.
 */
export const playCase = async (options: {
    testCase: CorpusCase;
    config: Config;
    wakeWord?: string;
    stt?: SpeechService;
    tts?: SpeechService;
    homeAssistantPhrases: readonly string[];
    live: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
}): Promise<CaseResult> => {
    const { testCase, tts, signal } = options;
    const timeoutMs = options.timeoutMs ?? 60_000;
    const calls: AuditEntry[] = [];
    let route: Route | undefined;
    const { config } = options;
    const core = createCore({
        config: {
            ...config,
            store: { path: ":memory:" },
            home_assistant: { ...config.home_assistant, fast_path: true },
        },
        homeAssistant: ({ text }) =>
            Promise.resolve(
                options.homeAssistantPhrases.includes(barePhrase(text)) ? "Done." : undefined,
            ),
        onRoute: (seen) => route = seen,
        stt: options.stt,
        tts,
        brain: options.live ? undefined : scriptedBrain(testCase.tools),
        onToolCall: (entry) => calls.push(entry),
    });

    try {
        // The core only uses a service once it has seen it become ready.
        await Promise.all([options.stt?.ready, tts?.ready]);

        // Resolves with why the turn went wrong, or `undefined` when it is done.
        const finished = Promise.withResolvers<string | undefined>();
        const latency: Latency = {};
        const asked = new Set<string>();
        let started = 0;
        let turn_id: string | undefined;
        let replied = false;
        let replyStream = false;
        let heard: string | undefined;
        let failure: string | undefined;

        const mark = (stage: keyof Latency): void => {
            latency[stage] ??= Math.round(performance.now() - started);
        };

        const answer = async (confirmation_id: string): Promise<void> => {
            // The reducer is still handling the request that called `send`.
            await Promise.resolve();

            if (testCase.answer === undefined || asked.has(confirmation_id)) {
                return session.answer(confirmation_id, false);
            }

            asked.add(confirmation_id);
            session.wake();
            await feed(session, testCase.answer);
            session.endUtterance();
        };

        const send = (message: CoreMessage): void => {
            if (message.type === "turn_state" && message.state === "listening") {
                turn_id ??= message.turn_id;
            }
            if (message.type === "error") failure = message.message;
            if (!("turn_id" in message) || message.turn_id !== turn_id) return;

            if (message.type === "transcript" && heard === undefined) {
                heard = message.text;
                mark("transcript");
            } else if (message.type === "reply_delta") {
                mark("reply");
                replied = true;
            } else if (message.type === "audio_start") {
                replyStream = replied;
            } else if (message.type === "confirmation_request") {
                mark("reply");
                replied = true;
                answer(message.confirmation_id).catch(finished.reject);
            } else if (message.type === "turn_state") {
                if (message.state === "failed") {
                    finished.resolve(`the turn failed${failure ? `: ${failure}` : ""}`);
                } else if (message.state === "cancelled") {
                    finished.resolve("the turn was cancelled");
                } else if (message.state === "done") {
                    finished.resolve(undefined);
                }
            }
        };

        const session = core.openSession({
            device: "replay",
            send,
            sendAudio: tts
                ? () => {
                    mark("audio");
                    if (replyStream) mark("replyAudio");
                }
                : undefined,
        });
        const timer = setTimeout(
            () => finished.resolve(`timed out after ${timeoutMs / 1000} s`),
            timeoutMs,
        );
        const onAbort = (): void => finished.reject(signal?.reason);

        signal?.addEventListener("abort", onAbort, { once: true });

        try {
            signal?.throwIfAborted();
            session.wake(options.wakeWord);
            await feed(session, testCase.pcm);

            started = performance.now();
            session.endUtterance();

            const turnProblem = await finished.promise;
            const routeProblem = route !== undefined && route !== testCase.route
                ? `routed to ${route}, expected ${testCase.route}`
                : undefined;
            const actionsProblem = routeProblem ?? actionProblem(testCase.tools, calls);
            const text = heard ?? "";

            return {
                name: testCase.name,
                expected: testCase.text,
                heard: text,
                ...wordErrors(testCase.text, text, testCase.also),
                actionsRight: actionsProblem === undefined,
                problem: turnProblem ?? actionsProblem,
                latency,
            };
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
        }
    } finally {
        await core.close();
    }
};
