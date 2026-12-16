/** The format of PCM audio: samples per second, bytes per sample and channel count. */
export type AudioFormat = {
    readonly rate: number;
    readonly width: number;
    readonly channels: number;
};

/** A piece of PCM audio and its format. */
export type AudioChunk = AudioFormat & { readonly audio: Uint8Array };
