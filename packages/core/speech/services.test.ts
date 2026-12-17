import { assertEquals, assertRejects } from "@std/assert";
import type { SpeechProcess } from "./process.ts";
import { startService, startSpeech } from "./services.ts";
import { withService } from "./test_service.ts";
import { decodeEvents, encodeEvent } from "./wyoming.ts";

const languages = ["en"];
const sttInfo = { asr: [{ name: "p" }] };
const ttsInfo = { tts: [{ name: "p", supports_synthesize_streaming: true }] };

const answerInfo = (data: Record<string, unknown>) =>
async (session: {
    until: (type: string) => Promise<unknown>;
    send: (...events: { type: string; data: Record<string, unknown> }[]) => Promise<void>;
    drain: () => Promise<void>;
}): Promise<void> => {
    await session.until("describe");
    await session.send({ type: "info", data });
    await session.drain();
};

const freePort = (): number => {
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const { port } = listener.addr as Deno.NetAddr;

    listener.close();

    return port;
};

/** A fake service process listening at `uri`, which the test ends with `exit`. */
const fakeProcess = (uri: string) => {
    let exit: (outcome: string) => void = () => {};
    const exited = new Promise<string>((resolve) => (exit = resolve));
    const stops: number[] = [];
    const process: SpeechProcess = {
        uri,
        exited,
        stop: () => {
            stops.push(1);
            exit("exited with code 0");

            return Promise.resolve();
        },
    };

    return { process, exit, stops, start: () => process };
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

Deno.test("a uri service is ready once it answers describe with the right kind", async () => {
    await withService(answerInfo(sttInfo), async (service) => {
        const speech = startSpeech({ stt: { uri: service.uri } }, languages);

        assertEquals(speech.tts, undefined);
        assertEquals(speech.stt?.uri, service.uri);

        await speech.stt?.ready;
        await speech.close();
        await service.settled();
    });
});

Deno.test("a stt service that offers no speech-to-text isn't ready", async () => {
    await withService(answerInfo(ttsInfo), async (service) => {
        const speech = startService("stt", { uri: service.uri }, languages);

        await assertRejects(() => speech.ready, Error, "doesn't offer speech-to-text");
        await speech.close();
        await service.settled();
    });
});

Deno.test("a tts service must support streaming synthesis", async () => {
    const plain = { tts: [{ name: "p" }] };

    await withService(answerInfo(plain), async (service) => {
        const speech = startService("tts", { uri: service.uri }, languages);

        await assertRejects(() => speech.ready, Error, "must support streaming synthesis");
        await speech.close();
        await service.settled();
    });
    await withService(answerInfo(ttsInfo), async (service) => {
        const speech = startService("tts", { uri: service.uri }, languages);

        await speech.ready;
        await speech.close();
        await service.settled();
    });
});

Deno.test("a uri service that isn't listening fails at once, without retries", async () => {
    const uri = `tcp://127.0.0.1:${freePort()}`;
    const speech = startService("stt", { uri }, languages, { retryMs: 1 });

    await assertRejects(() => speech.ready, Error, `Can't connect to ${uri}`);
    await speech.close();
});

Deno.test("a spawned service is tried again until it listens", async () => {
    const port = freePort();
    const child = fakeProcess(`tcp://127.0.0.1:${port}`);
    const speech = startService("stt", { command: ["stt"] }, languages, {
        retryMs: 10,
        start: child.start,
    });
    const ready = speech.ready;

    await sleep(60);

    const listener = Deno.listen({ hostname: "127.0.0.1", port });
    const served = (async () => {
        const conn = await listener.accept();

        for await (const event of decodeEvents(conn.readable)) {
            if (event.type !== "describe") continue;

            await conn.write(encodeEvent({ type: "info", data: sttInfo }));
            break;
        }
    })();

    await ready;
    await served;
    listener.close();
    assertEquals(child.stops, []);
    await speech.close();
    assertEquals(child.stops.length, 1);
});

Deno.test("a spawned service that answers with the wrong kind isn't tried again", async () => {
    await withService(answerInfo(sttInfo), async (service) => {
        const child = fakeProcess(service.uri);
        const speech = startService("tts", { command: ["tts"] }, languages, {
            retryMs: 1,
            start: child.start,
        });

        await assertRejects(() => speech.ready, Error, "must support streaming synthesis");
        await speech.close();
        await service.settled();
    });
});

Deno.test("ready fails with how the process ended when it exits before listening", async () => {
    const child = fakeProcess(`tcp://127.0.0.1:${freePort()}`);
    const speech = startService("stt", { command: ["stt"] }, languages, {
        retryMs: 10,
        start: child.start,
    });

    await sleep(30);
    child.exit("exited with code 1, last output: boom");

    await assertRejects(
        () => speech.ready,
        Error,
        "The speech-to-text service exited with code 1, last output: boom",
    );
    await speech.close();
});

Deno.test("a connected service that never answers describe fails after the timeout", async () => {
    await withService(async (session) => {
        await session.drain();
    }, async (service) => {
        const speech = startService("stt", { uri: service.uri }, languages, {
            describeTimeoutMs: 50,
        });

        await assertRejects(() => speech.ready, Error, "didn't answer describe");
        await speech.close();
        await service.settled();
    });
});

Deno.test("close while waiting stops the process, ends the wait and can be repeated", async () => {
    const child = fakeProcess(`tcp://127.0.0.1:${freePort()}`);
    const speech = startService("stt", { command: ["stt"] }, languages, {
        retryMs: 10,
        start: child.start,
    });
    const ready = speech.ready;

    await sleep(30);
    await speech.close();
    await speech.close();

    await assertRejects(() => ready, Error, "was closed");
    assertEquals(child.stops.length, 1);
});

Deno.test("aborting the signal closes the services", async () => {
    const child = fakeProcess(`tcp://127.0.0.1:${freePort()}`);
    const abort = new AbortController();
    const speech = startService("tts", { command: ["tts"] }, languages, {
        retryMs: 10,
        start: child.start,
        signal: abort.signal,
    });
    const ready = speech.ready;

    await sleep(30);
    abort.abort();

    await assertRejects(() => ready, Error, "was closed");
    assertEquals(child.stops.length, 1);
});

Deno.test("a rejected ready that nobody awaits isn't an unhandled rejection", async () => {
    const speech = startSpeech({ stt: { uri: `tcp://127.0.0.1:${freePort()}` } }, languages);

    await sleep(50);
    await speech.close();
});

Deno.test("a command that can't start gives a service whose ready rejects", async () => {
    const service = startService("stt", { command: ["nope"] }, languages, {
        start: () => {
            throw new Error("Can't start nope: not found");
        },
    });

    assertEquals(service.uri, "");
    await assertRejects(() => service.ready, Error, "Can't start nope");
    await service.close();
});

Deno.test("with no services configured there is nothing to start or close", async () => {
    const speech = startSpeech({}, languages);

    assertEquals([speech.stt, speech.tts], [undefined, undefined]);
    await speech.close();
});

Deno.test("both services start from their commands, named stt and tts, and close together", async () => {
    const started: string[] = [];
    const children = [fakeProcess("tcp://127.0.0.1:1"), fakeProcess("tcp://127.0.0.1:1")];
    const speech = startSpeech(
        { stt: { command: ["a"] }, tts: { command: ["b", "x"] } },
        languages,
        {
            retryMs: 10_000,
            start: (options) => {
                started.push(`${options.name} ${options.command.join(" ")}`);

                return children[started.length - 1].process;
            },
        },
    );

    assertEquals(started, ["stt a --languages en", "tts b x --languages en"]);
    await speech.close();
    assertEquals(children.map((child) => child.stops.length), [1, 1]);
});

Deno.test("a command service gets the languages as one comma list, and a uri service isn't started", async () => {
    const commands: (readonly string[])[] = [];
    const child = fakeProcess("tcp://127.0.0.1:1");
    const speech = startSpeech(
        { stt: { command: ["a", "--x"] }, tts: { uri: `tcp://127.0.0.1:${freePort()}` } },
        ["en", "fr"],
        {
            retryMs: 10_000,
            start: (options) => {
                commands.push(options.command);

                return child.process;
            },
        },
    );

    assertEquals(commands, [["a", "--x", "--languages", "en,fr"]]);
    await speech.close();
});
