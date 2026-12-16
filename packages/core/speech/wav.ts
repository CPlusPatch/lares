import type { AudioFormat } from "./audio.ts";

const headerBytes = 44;
const streamedSize = 0xFFFFFFFF;
const extensible = 0xFFFE;
// The tail of the PCM sub-format GUID, after its two-byte format code.
const guidTail = [0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xAA, 0, 0x38, 0x9B, 0x71];

const ascii = (bytes: Uint8Array, offset: number, length = 4): string =>
    String.fromCharCode(...bytes.subarray(offset, offset + length));

const parseFormat = (
    view: DataView,
    bytes: Uint8Array,
    start: number,
    size: number,
): AudioFormat => {
    if (size < 16) throw new Error("Invalid WAV: the fmt chunk is too short.");

    const tag = view.getUint16(start, true);
    const channels = view.getUint16(start + 2, true);
    const rate = view.getUint32(start + 4, true);
    const blockAlign = view.getUint16(start + 12, true);
    const bits = view.getUint16(start + 14, true);
    let code = tag;

    if (tag === extensible) {
        const tail = bytes.subarray(start + 26, start + 40);

        if (size < 40 || !guidTail.every((byte, i) => tail[i] === byte)) {
            throw new Error("Unsupported WAV: an extensible format that isn't PCM.");
        }
        code = view.getUint16(start + 24, true);
    }

    if (code !== 1 || bits !== 16) {
        throw new Error(
            `Unsupported WAV: only 16-bit PCM works, not format ${code} at ${bits} bits.`,
        );
    }
    if (channels < 1 || rate < 1 || blockAlign !== channels * 2) {
        throw new Error("Invalid WAV: the fmt chunk has a bad channel count, rate or block size.");
    }

    return { rate, width: 2, channels };
};

/**
 * Reads a RIFF/WAVE file of 16-bit PCM. A data chunk whose size is `0xFFFFFFFF` or runs past the end
 * of the file, as in a streamed WAV, ends at the end of the file.
 */
export const decodeWav = (bytes: Uint8Array): { format: AudioFormat; pcm: Uint8Array } => {
    if (bytes.length < 12 || ascii(bytes, 0) !== "RIFF" || ascii(bytes, 8) !== "WAVE") {
        throw new Error("Invalid WAV: not a RIFF/WAVE file.");
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let format: AudioFormat | undefined;

    for (let position = 12; position + 8 <= bytes.length;) {
        const id = ascii(bytes, position);
        const size = view.getUint32(position + 4, true);
        const start = position + 8;

        if (id === "data") {
            if (format === undefined) {
                throw new Error("Invalid WAV: the data chunk comes before fmt.");
            }

            const end = size === streamedSize ? bytes.length : Math.min(start + size, bytes.length);
            const frame = format.channels * format.width;

            return { format, pcm: bytes.subarray(start, end - ((end - start) % frame)) };
        }

        if (start + size > bytes.length) {
            throw new Error(`Invalid WAV: the ${id} chunk is cut off.`);
        }
        if (id === "fmt ") format = parseFormat(view, bytes, start, size);

        position = start + size + (size & 1);
    }

    throw new Error(
        format === undefined ? "Invalid WAV: no fmt chunk." : "Invalid WAV: no data chunk.",
    );
};

/** A WAV file of `chunks` of 16-bit PCM in `format`. */
export const encodeWav = (format: AudioFormat, chunks: readonly Uint8Array[]): Uint8Array => {
    const { rate, width, channels } = format;
    const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0);

    if (width !== 2) throw new Error(`Can't write a WAV with ${width * 8}-bit samples.`);
    if (!Number.isInteger(channels) || channels < 1 || !Number.isInteger(rate) || rate < 1) {
        throw new Error("Can't write a WAV without a positive channel count and rate.");
    }
    if (size % (channels * width) !== 0) throw new Error("The PCM isn't a whole number of frames.");
    if (size > streamedSize - 36) throw new Error("The PCM is too long for a WAV.");

    const bytes = new Uint8Array(headerBytes + size);
    const view = new DataView(bytes.buffer);
    const text = (offset: number, value: string): void =>
        bytes.set(new TextEncoder().encode(value), offset);

    text(0, "RIFF");
    view.setUint32(4, 36 + size, true);
    text(8, "WAVE");
    text(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, channels, true);
    view.setUint32(24, rate, true);
    view.setUint32(28, rate * channels * width, true);
    view.setUint16(32, channels * width, true);
    view.setUint16(34, width * 8, true);
    text(36, "data");
    view.setUint32(40, size, true);

    let offset = headerBytes;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }

    return bytes;
};
