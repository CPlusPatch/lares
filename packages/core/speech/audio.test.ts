import { assertEquals } from "@std/assert";
import { type AudioFormat, pcmFrames } from "./audio.ts";

const mono = { rate: 16000, width: 2, channels: 1 };

const lengths = async (pcm: Uint8Array, format: AudioFormat = mono): Promise<number[]> =>
    (await Array.fromAsync(pcmFrames(pcm, format))).map((frame) => frame.length);

Deno.test("PCM is split into frames of 100 ms with a shorter last one", async () => {
    assertEquals(await lengths(new Uint8Array(7000)), [3200, 3200, 600]);
    assertEquals(await lengths(new Uint8Array(3200)), [3200]);
    assertEquals(await lengths(new Uint8Array(0)), []);
});

Deno.test("a frame holds whole samples of every channel", async () => {
    const stereo = { rate: 44100, width: 2, channels: 2 };

    assertEquals(await lengths(new Uint8Array(40000), stereo), [17640, 17640, 4720]);
});
