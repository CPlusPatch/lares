import {
    type ServiceConfig,
    type SpeechConfig,
    type SpeechKind,
    speechNames,
} from "../speech/services.ts";

/** The `kind` service of `config`, or an `Error` that shows the config to add. */
export const requireService = (config: SpeechConfig, kind: SpeechKind): ServiceConfig => {
    const service = config[kind];
    if (service) return service;

    throw new Error(
        `No ${speechNames[kind]} service is configured. Add this to the config file:\n\n` +
            `[speech.${kind}]\ncommand = ["uv", "run", "lares-speech", "${kind}"]`,
    );
};
