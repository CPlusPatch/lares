import { z } from "zod";
import { exchange } from "./exchange.ts";

/** What a speech service says it can do. */
export type ServiceInfo = {
    /** It has a speech-to-text program. */
    stt: boolean;
    /** A text-to-speech program accepts text as it is written. */
    streamingTts: boolean;
};

const info = z.object({
    asr: z.array(z.unknown()).catch([]),
    tts: z.array(
        z.looseObject({ supports_synthesize_streaming: z.boolean().catch(false) }),
    ).catch([]),
});

/** Asks the service at `uri` what it can do. */
export const describe = async (
    options: { uri: string; signal?: AbortSignal },
): Promise<ServiceInfo> => {
    const events = exchange({
        ...options,
        send: (connection) => connection.send({ type: "describe", data: {} }),
    });

    for await (const event of events) {
        if (event.type !== "info") continue;

        const { asr, tts } = info.parse(event.data);

        return {
            stt: asr.length > 0,
            streamingTts: tts.some((program) => program.supports_synthesize_streaming),
        };
    }

    throw new Error(`The service at ${options.uri} closed the connection before it sent its info.`);
};
