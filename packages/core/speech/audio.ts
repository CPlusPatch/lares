/** The format of PCM audio: samples per second, bytes per sample and channel count. */
export type AudioFormat = {
    readonly rate: number;
    readonly width: number;
    readonly channels: number;
};

/** A piece of PCM audio and its format. */
export type AudioChunk = AudioFormat & { readonly audio: Uint8Array };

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
