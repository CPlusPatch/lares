import type { CoreMessage } from "@lares/protocol";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { fakeBrain } from "./brain/fake.ts";
import { runChat } from "./cli/chat.ts";
import { type Service, type Session, withService } from "./speech/test_service.ts";
import {
    type Client,
    config,
    connectedClient,
    plain,
    rememberBrain,
    token,
    until,
    withE2eServer,
} from "./endpoint/test_server.ts";

const states = (client: Client): string[] =>
    client.messages.flatMap((m) => m.type === "turn_state" ? [m.state] : []);

const reply = (client: Client): string =>
    client.messages.flatMap((m) => m.type === "reply_delta" ? [m.text] : []).join("");

const isDone = (messages: CoreMessage[]): boolean =>
    messages.some((m) => m.type === "turn_state" && m.state === "done");

const confirmations = (client: Client): CoreMessage[] =>
    client.messages.filter((m) => m.type === "confirmation_request");

const asked = async (client: Client, count = 1): Promise<void> =>
    await client.waitFor((messages) =>
        messages.filter((m) => m.type === "confirmation_request").length >= count
    );

Deno.test("a plain turn goes thinking, reply deltas, done", async () => {
    await withE2eServer(plain, async (connect) => {
        const client = await connectedClient(connect);

        client.send({ type: "text", text: "hi" });
        await client.waitFor(isDone);

        assertEquals(states(client), ["thinking", "replying", "done"]);
        assertEquals(
            client.messages.filter((m) => m.type === "reply_delta").map((m) => m.text),
            ["Hello ", "there."],
        );
    });
});

Deno.test("typing yes to a confirmation approves it", async () => {
    await withE2eServer({ brain: rememberBrain }, async (connect, core) => {
        const client = await connectedClient(connect);

        client.send({ type: "text", text: "remember milk" });
        await asked(client);
        client.send({ type: "text", text: "yes" });
        await client.waitFor(isDone);

        const rows = core.audit.recent(10);
        assertStringIncludes(reply(client), "Saved note");
        assertEquals(rows.length, 1);
        assertEquals(rows[0].tool, "remember");
        assertEquals(rows[0].approved, true);
    });
});

Deno.test("typing non to a confirmation declines it and saves nothing", async () => {
    await withE2eServer({ brain: rememberBrain }, async (connect, core) => {
        const client = await connectedClient(connect);

        client.send({ type: "text", text: "remember milk" });
        await asked(client);
        client.send({ type: "text", text: "non" });
        await client.waitFor(isDone);

        const rows = core.audit.recent(10);
        assert(!reply(client).includes("Saved note"));
        assertStringIncludes(reply(client), "No notes found.");
        assertEquals(rows.length, 1);
        assertEquals(rows[0].approved, false);
    });
});

Deno.test("an unclear answer repeats the same confirmation and a later yes finishes the turn", async () => {
    await withE2eServer({ brain: rememberBrain }, async (connect, core) => {
        const client = await connectedClient(connect);

        client.send({ type: "text", text: "remember milk" });
        await asked(client);
        client.send({ type: "text", text: "maybe later" });
        await asked(client, 2);

        const [first, second] = confirmations(client);
        assert(first.type === "confirmation_request" && second.type === "confirmation_request");
        assertEquals(second.confirmation_id, first.confirmation_id);
        assert(!client.messages.some((m) => m.type === "turn_state" && m.state === "done"));

        client.send({ type: "text", text: "yes" });
        await client.waitFor(isDone);

        assertEquals(core.audit.recent(10).map((row) => row.approved), [true]);
    });
});

Deno.test("an unanswered confirmation expires as a no and the turn finishes", async () => {
    const short = { ...config, confirmations: { ...config.confirmations, timeout_s: 1 } };

    await withE2eServer({ brain: rememberBrain, config: short }, async (connect, core) => {
        const client = await connectedClient(connect);

        client.send({ type: "text", text: "remember milk" });
        await client.waitFor(isDone);

        assert(!reply(client).includes("Saved note"));
        assertStringIncludes(reply(client), "No notes found.");
        assertEquals(core.audit.recent(10).map((row) => row.approved), [false]);
    });
});

Deno.test("text during a turn cancels it and starts a new one", async () => {
    const brain = () => fakeBrain(() => ["a", "b", "c", "d"], { delayMs: 50 });

    await withE2eServer({ brain }, async (connect) => {
        const client = await connectedClient(connect);

        client.send({ type: "text", text: "one" });
        await client.waitFor((messages) => messages.some((m) => m.type === "reply_delta"));

        const first = client.messages.find((m) => m.type === "turn_state");
        assert(first?.type === "turn_state");
        client.send({ type: "text", text: "two" });
        await client.waitFor(isDone);

        const finals = client.messages.flatMap((m) =>
            m.type === "turn_state" && (m.state === "cancelled" || m.state === "done")
                ? [[m.state, m.turn_id]]
                : []
        );
        assertEquals(finals.map(([state]) => state), ["cancelled", "done"]);
        assertEquals(finals[0][1], first.turn_id);
        assert(finals[1][1] !== first.turn_id);
    });
});

const audioFormat = { rate: 22_050, width: 2, channels: 1 };

/** Answers each synthesis with two audio chunks, `[1, 2]` and `[3, 4]`. */
const speaks = async (session: Session): Promise<void> => {
    await session.until("synthesize-stop");
    await session.send(
        { type: "audio-start", data: audioFormat },
        { type: "audio-chunk", data: audioFormat, payload: new Uint8Array([1, 2]) },
        { type: "audio-chunk", data: audioFormat, payload: new Uint8Array([3, 4]) },
        { type: "audio-stop", data: {} },
        { type: "synthesize-stopped", data: {} },
    );
    await session.drain();
};

const withTts = (
    handler: (session: Session) => Promise<void>,
    run: (service: Service, tts: { uri: string; ready: Promise<void> }) => Promise<void>,
): Promise<void> =>
    withService(
        handler,
        (service) => run(service, { uri: service.uri, ready: Promise.resolve() }),
    );

/** What a client received, in order, with each binary frame as "frame". */
const order = (client: Client): string[] =>
    client.received.map((m) =>
        m instanceof Uint8Array ? "frame" : m.type === "turn_state" ? `state:${m.state}` : m.type
    );

Deno.test("a speaker endpoint gets the reply as audio_start, frames, audio_stop, then done", async () => {
    await withTts(speaks, async (service, tts) => {
        await withE2eServer({ ...plain, tts }, async (connect) => {
            const client = await connectedClient(connect, { speaker: true });

            client.send({ type: "text", text: "hi" });
            await client.waitFor(isDone);

            assertEquals(order(client), [
                "welcome",
                "state:thinking",
                "state:replying",
                "reply_delta",
                "reply_delta",
                "audio_start",
                "frame",
                "frame",
                "audio_stop",
                "state:done",
            ]);
            assertEquals(client.frames, [new Uint8Array([1, 2]), new Uint8Array([3, 4])]);
            assertEquals(client.messages.find((m) => m.type === "audio_start")?.rate, 22_050);
            assertEquals(
                service.sessions[0].received.filter((e) => e.type === "synthesize-chunk").map((e) =>
                    e.data.text
                ),
                ["Hello ", "there."],
            );
        });
    });
});

Deno.test("an endpoint without a speaker gets no audio and the TTS gets no connection", async () => {
    await withTts(speaks, async (service, tts) => {
        await withE2eServer({ ...plain, tts }, async (connect) => {
            const client = await connectedClient(connect);

            client.send({ type: "text", text: "hi" });
            await client.waitFor(isDone);

            assertEquals(order(client), [
                "welcome",
                "state:thinking",
                "state:replying",
                "reply_delta",
                "reply_delta",
                "state:done",
            ]);
            assertEquals(service.sessions.length, 0);
        });
    });
});

Deno.test("a TTS that isn't ready yet gives speech_unavailable and the reply still finishes", async () => {
    const tts = { uri: "tcp://127.0.0.1:1", ready: new Promise<void>(() => {}) };

    await withE2eServer({ ...plain, tts }, async (connect) => {
        const client = await connectedClient(connect, { speaker: true });

        client.send({ type: "text", text: "hi" });
        await client.waitFor(isDone);

        const kinds = order(client);

        assertEquals(kinds.filter((kind) => kind === "reply_delta").length, 2);
        assertEquals(kinds.filter((kind) => kind === "error").length, 1);
        assertEquals(kinds.at(-1), "state:done");
        assertEquals(client.frames, []);
        assertEquals(
            client.messages.flatMap((m) => m.type === "error" ? [m.code] : []),
            ["speech_unavailable"],
        );
    });
});

Deno.test("cancelling mid-speech closes the TTS connection and sends no audio", async () => {
    let waiting = false;
    let closed = false;

    await withTts(async (session) => {
        await session.until("synthesize-stop");
        waiting = true;
        await session.drain();
        closed = true;
    }, async (_service, tts) => {
        await withE2eServer({ ...plain, tts }, async (connect) => {
            const client = await connectedClient(connect, { speaker: true });

            client.send({ type: "text", text: "hi" });
            await until(() => waiting);
            client.send({ type: "cancel" });
            await client.waitFor((messages) =>
                messages.some((m) => m.type === "turn_state" && m.state === "cancelled")
            );
            await until(() => closed);

            assertEquals(order(client).slice(-1), ["state:cancelled"]);
            assertEquals(client.frames, []);
        });
    });
});

/** A stdin stand-in the test pushes lines to. */
const scriptedInput = (): {
    stream: ReadableStream<Uint8Array>;
    line: (text: string) => void;
    end: () => void;
} => {
    const encoder = new TextEncoder();
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    const writer = writable.getWriter();

    return {
        stream: readable,
        line: (text) => void writer.write(encoder.encode(`${text}\n`)),
        end: () => void writer.close(),
    };
};

const chatOptions = (url: string, input: ReadableStream<Uint8Array>, tokenToUse = token) => {
    let output = "";

    return {
        options: {
            url,
            device: "kitchen",
            token: tokenToUse,
            input,
            print: (text: string) => void (output += text),
        },
        output: () => output,
    };
};

Deno.test("chat prints a plain reply and exits 0 when input ends mid-turn", async () => {
    await withE2eServer(plain, async (_connect, _core, url) => {
        const input = scriptedInput();
        const chat = chatOptions(url, input.stream);
        const exit = runChat(chat.options);

        input.line("hi");
        input.end();

        assertEquals(await exit, 0);
        assertEquals(chat.output(), "Hello there.\n");
    });
});

Deno.test("chat shows a confirmation question and takes a typed yes", async () => {
    await withE2eServer({ brain: rememberBrain }, async (_connect, core, url) => {
        const input = scriptedInput();
        const chat = chatOptions(url, input.stream);
        const exit = runChat(chat.options);

        input.line("remember milk");
        await until(() => chat.output().includes("(yes/no)"));
        input.line("yes");
        input.end();

        assertEquals(await exit, 0);
        assertStringIncludes(chat.output(), 'Should I remember "milk"? (yes/no)\n');
        assertStringIncludes(chat.output(), "Saved note");
        assertEquals(core.audit.recent(10).map((row) => row.approved), [true]);
    });
});

Deno.test("chat with a bad token prints the unauthorized error and exits 1", async () => {
    await withE2eServer(plain, async (_connect, _core, url) => {
        const input = scriptedInput();
        const chat = chatOptions(url, input.stream, "lrs_wrong");

        assertEquals(await runChat(chat.options), 1);
        assertStringIncludes(chat.output(), "Error: ");
        input.end();
    });
});
