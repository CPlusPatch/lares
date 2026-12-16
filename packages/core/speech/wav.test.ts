import { assertEquals, assertThrows } from "@std/assert";
import { decodeWav, encodeWav } from "./wav.ts";

const text = (value: string): number[] => [...new TextEncoder().encode(value)];
const u16 = (value: number): number[] => [value & 0xFF, value >> 8];
const u32 = (
    value: number,
): number[] => [...u16(value & 0xFFFF), ...u16(Math.floor(value / 65536))];

const chunk = (id: string, body: number[], size = body.length): number[] => [
    ...text(id),
    ...u32(size),
    ...body,
    ...(body.length % 2 ? [0] : []),
];

const fmtBody = (rate: number, channels: number, bits = 16): number[] => [
    ...u16(1),
    ...u16(channels),
    ...u32(rate),
    ...u32(rate * channels * bits / 8),
    ...u16(channels * bits / 8),
    ...u16(bits),
];

const extensibleBody = (rate: number, channels: number, code = 1): number[] => [
    ...u16(0xFFFE),
    ...u16(channels),
    ...u32(rate),
    ...u32(rate * channels * 2),
    ...u16(channels * 2),
    ...u16(16),
    ...u16(22),
    ...u16(16),
    ...u32(0),
    ...u16(code),
    0,
    0,
    0,
    0,
    0x10,
    0,
    0x80,
    0,
    0,
    0xAA,
    0,
    0x38,
    0x9B,
    0x71,
];

const riff = (...chunks: number[][]): Uint8Array =>
    new Uint8Array([...text("RIFF"), ...u32(0), ...text("WAVE"), ...chunks.flat()]);

const pcm = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

Deno.test("a WAV written and read back keeps its format and PCM", () => {
    const format = { rate: 22050, width: 2, channels: 2 };
    const bytes = encodeWav(format, [pcm.subarray(0, 4), pcm.subarray(4)]);

    assertEquals(bytes.length, 44 + 8);
    assertEquals(decodeWav(bytes), { format, pcm });
});

Deno.test("an empty WAV has an empty PCM", () => {
    const format = { rate: 16000, width: 2, channels: 1 };

    assertEquals(decodeWav(encodeWav(format, [])), { format, pcm: new Uint8Array() });
});

Deno.test("a WAV with the extensible format and a PCM sub-format reads as PCM", () => {
    const bytes = riff(chunk("fmt ", extensibleBody(48000, 2)), chunk("data", [...pcm]));

    assertEquals(decodeWav(bytes), { format: { rate: 48000, width: 2, channels: 2 }, pcm });
});

Deno.test("a WAV skips chunks it doesn't know, before and after the data", () => {
    const bytes = riff(
        chunk("LIST", text("INFOabc")),
        chunk("fmt ", fmtBody(16000, 1)),
        chunk("junk", [9, 9, 9]),
        chunk("data", [...pcm]),
        chunk("id3 ", [1, 2]),
    );

    assertEquals(decodeWav(bytes), { format: { rate: 16000, width: 2, channels: 1 }, pcm });
});

Deno.test("a chunk of odd size is followed by a pad byte", () => {
    const bytes = riff(
        chunk("odd ", [1, 2, 3]),
        chunk("fmt ", fmtBody(8000, 1)),
        chunk("data", [...pcm]),
    );

    assertEquals(decodeWav(bytes).pcm, pcm);
});

Deno.test("a data size of 0xFFFFFFFF or past the end of the file ends at the end of the file", () => {
    for (const size of [0xFFFFFFFF, 1000]) {
        const bytes = riff(chunk("fmt ", fmtBody(16000, 1)), chunk("data", [...pcm], size));

        assertEquals(decodeWav(bytes).pcm, pcm);
    }
});

Deno.test("a streamed data chunk drops a trailing partial frame", () => {
    const bytes = riff(
        chunk("fmt ", fmtBody(16000, 2)),
        chunk("data", [...pcm, 9, 9], 0xFFFFFFFF),
    );

    assertEquals(decodeWav(bytes).pcm, pcm);
});

Deno.test("a data size shorter than the file ignores what follows", () => {
    const bytes = riff(chunk("fmt ", fmtBody(16000, 1)), chunk("data", [...pcm.subarray(0, 4)]), [
        7,
        7,
    ]);

    assertEquals(decodeWav(bytes).pcm, pcm.subarray(0, 4));
});

Deno.test("a WAV that isn't 16-bit PCM or is malformed throws a clear error", () => {
    const fmt = chunk("fmt ", fmtBody(16000, 1));
    const data = chunk("data", [...pcm]);
    const bad: [string, Uint8Array, string][] = [
        ["not a WAV", new Uint8Array(text("hello world, not a wav")), "not a RIFF/WAVE"],
        ["too short", new Uint8Array(text("RIFF")), "not a RIFF/WAVE"],
        ["8-bit", riff(chunk("fmt ", fmtBody(16000, 1, 8)), data), "only 16-bit PCM"],
        [
            "float",
            riff(chunk("fmt ", [...u16(3), ...fmtBody(16000, 1, 16).slice(2)]), data),
            "format 3",
        ],
        ["extensible float", riff(chunk("fmt ", extensibleBody(16000, 1, 3)), data), "format 3"],
        [
            "extensible other GUID",
            riff(chunk("fmt ", extensibleBody(16000, 1).with(-1, 0)), data),
            "isn't PCM",
        ],
        ["zero channels", riff(chunk("fmt ", fmtBody(16000, 0)), data), "bad channel count"],
        ["short fmt", riff(chunk("fmt ", [1, 0, 1, 0]), data), "too short"],
        ["data before fmt", riff(data, fmt), "before fmt"],
        ["no fmt", riff(chunk("LIST", [1, 2])), "no fmt chunk"],
        ["no data", riff(fmt), "no data chunk"],
        [
            "cut-off chunk",
            riff(fmt, chunk("LIST", [1, 2, 3, 4], 100), data),
            "LIST chunk is cut off",
        ],
    ];

    for (const [name, bytes, message] of bad) {
        assertThrows(() => decodeWav(bytes), Error, message, name);
    }
});

Deno.test("encodeWav refuses audio it can't write", () => {
    const format = { rate: 16000, width: 2, channels: 1 };

    assertThrows(() => encodeWav({ ...format, width: 1 }, []), Error, "8-bit");
    assertThrows(() => encodeWav({ ...format, channels: 0 }, []), Error, "positive");
    assertThrows(() => encodeWav(format, [new Uint8Array(3)]), Error, "whole number of frames");
});
