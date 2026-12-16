import type { SpeechProcess } from "../speech/process.ts";
import type { Session } from "../speech/test_service.ts";

/** What a speech-to-text service says in `info`. */
export const sttInfo = { asr: [{ name: "p" }] };

/** What a streaming text-to-speech service says in `info`. */
export const ttsInfo = { tts: [{ name: "p", supports_synthesize_streaming: true }] };

/**
 * A fake service handler: it answers `describe` with `info`, and runs `work` on any other
 * connection. `work` starts after the first event.
 */
export const serving = (
    info: Record<string, unknown>,
    work: (session: Session) => Promise<void>,
): (session: Session) => Promise<void> =>
async (session) => {
    const first = await session.next();

    if (first?.type === "describe") {
        await session.send({ type: "info", data: info });
        await session.drain();

        return;
    }

    await work(session);
};

/** A fake service process at `uri` that counts how often it is stopped. */
export const fakeProcess = (uri: string): { start: () => SpeechProcess; stops: number[] } => {
    const stops: number[] = [];
    const process: SpeechProcess = {
        uri,
        exited: new Promise(() => {}),
        stop: () => {
            stops.push(1);

            return Promise.resolve();
        },
    };

    return { start: () => process, stops };
};
