import { type CoreMessage, protocolVersion } from "@lares/protocol";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { fakeBrain } from "../brain/fake.ts";
import { createCore } from "../core.ts";
import type { ConversationSession } from "../conversation/runner.ts";
import { endpointServer, isLoopback } from "./server.ts";
import {
    capabilities,
    config,
    connectedClient,
    endpoint,
    helloMessage,
    plain,
    rememberBrain,
    until,
    withServer,
} from "./test_server.ts";

Deno.test("a hello with another protocol version gets unsupported_version and a close", async () => {
    await withServer(plain, async (connect) => {
        const client = await connect();

        client.send(helloMessage({ v: protocolVersion + 1 }));

        assertEquals(await client.waitClosed(), 1002);
        assertEquals(client.messages.map((m) => m.type === "error" && m.code), [
            "unsupported_version",
        ]);
    });
});

Deno.test("a hello with an unknown token gets unauthorized and a close", async () => {
    await withServer(plain, async (connect) => {
        const client = await connect();

        client.send(helloMessage({ token: "lrs_wrong" }));

        assertEquals(await client.waitClosed(), 1008);
        assertEquals(client.messages.map((m) => m.type === "error" && m.code), ["unauthorized"]);
    });
});

Deno.test("a hello with another device's name gets unauthorized", async () => {
    await withServer(plain, async (connect) => {
        const client = await connect();

        client.send(helloMessage({ device: "desk" }));

        assertEquals(await client.waitClosed(), 1008);
        assertEquals(client.messages.map((m) => m.type === "error" && m.code), ["unauthorized"]);
    });
});

Deno.test("a first message that is not a hello gets bad_message and a close", async () => {
    await withServer(plain, async (connect) => {
        const text = await connect();
        const garbage = await connect();

        text.send({ type: "text", text: "hi" });
        garbage.sendRaw("{nope");

        assertEquals(await text.waitClosed(), 1002);
        assertEquals(await garbage.waitClosed(), 1002);
        assertEquals(text.messages.map((m) => m.type === "error" && m.code), ["bad_message"]);
        assertEquals(garbage.messages.map((m) => m.type === "error" && m.code), ["bad_message"]);
    });
});

Deno.test("a connection that sends no hello is closed", async () => {
    await withServer({ ...plain, helloTimeoutMs: 20 }, async (connect) => {
        const client = await connect();

        assertEquals(await client.waitClosed(), 1008);
        assertEquals(client.messages, []);
    });
});

Deno.test("a plain turn streams thinking, the reply and done", async () => {
    await withServer(plain, async (connect) => {
        const client = await connectedClient(connect);

        client.send({ type: "text", text: "hi" });
        await client.waitFor((messages) =>
            messages.some((m) => m.type === "turn_state" && m.state === "done")
        );

        const states = client.messages.flatMap((m) => m.type === "turn_state" ? [m.state] : []);
        const replies = client.messages.flatMap((m) => m.type === "reply_delta" ? [m.text] : []);
        assertEquals(client.messages[0].type, "welcome");
        assertEquals(states[0], "thinking");
        assertEquals(states.at(-1), "done");
        assertEquals(replies.join(""), "Hello there.");
    });
});

Deno.test("bad JSON, a stray binary frame, a second hello and a wake without a mic get bad_message and the connection stays", async () => {
    await withServer(plain, async (connect) => {
        const client = await connectedClient(connect);

        client.sendRaw("{nope");
        client.sendRaw(new Uint8Array([1, 2, 3]));
        client.send({ type: "text" });
        client.send(helloMessage());
        client.send({ type: "wake", pre_roll_ms: 250 });
        await client.waitFor((messages) => messages.length === 6);

        assertEquals(client.messages.slice(1).map((m) => m.type === "error" && m.code), [
            "bad_message",
            "bad_message",
            "bad_message",
            "bad_message",
            "bad_message",
        ]);

        client.send({ type: "text", text: "hi" });
        await client.waitFor((messages) =>
            messages.some((m) => m.type === "turn_state" && m.state === "done")
        );
        assertEquals(client.closed, undefined);
    });
});

Deno.test("cancel mid-reply ends the turn as cancelled", async () => {
    const brain = () => fakeBrain(() => ["a", "b", "c", "d"], { delayMs: 50 });

    await withServer({ brain }, async (connect) => {
        const client = await connectedClient(connect);

        client.send({ type: "text", text: "hi" });
        await client.waitFor((messages) => messages.some((m) => m.type === "reply_delta"));
        client.send({ type: "cancel" });
        await client.waitFor((messages) =>
            messages.some((m) => m.type === "turn_state" && m.state === "cancelled")
        );

        assert(!client.messages.some((m) => m.type === "turn_state" && m.state === "done"));
    });
});

Deno.test("a confirmation is asked, answered over the socket and audited", async () => {
    await withServer({ brain: rememberBrain }, async (connect, core) => {
        const client = await connectedClient(connect);

        client.send({ type: "text", text: "remember milk" });
        await client.waitFor((messages) => messages.some((m) => m.type === "confirmation_request"));

        const asked = client.messages.find((m) => m.type === "confirmation_request");
        assert(asked?.type === "confirmation_request");
        client.send({
            type: "confirmation_answer",
            confirmation_id: asked.confirmation_id,
            approved: true,
        });
        await client.waitFor((messages) =>
            messages.some((m) => m.type === "turn_state" && m.state === "done")
        );

        const replies = client.messages.flatMap((m) => m.type === "reply_delta" ? [m.text] : []);
        const rows = core.audit.recent(10);
        assertStringIncludes(replies[0], "Saved note");
        assertEquals(rows.length, 1);
        assertEquals(rows[0].tool, "remember");
        assertEquals(rows[0].approved, true);
    });
});

Deno.test("a binary frame instead of a hello gets bad_message and a close", async () => {
    await withServer(plain, async (connect) => {
        const client = await connect();

        client.sendRaw(new Uint8Array([1, 2]));

        assertEquals(await client.waitClosed(), 1002);
        assertEquals(client.messages.map((m) => m.type === "error" && m.code), ["bad_message"]);
    });
});

Deno.test("a plain HTTP request gets 426", async () => {
    const core = createCore({ config, brain: plain.brain });
    const server = endpointServer({ core, endpoint });

    try {
        const response = await fetch(`http://127.0.0.1:${server.addr.port}`);
        await response.body?.cancel();

        assertEquals(response.status, 426);
    } finally {
        await server.shutdown();
        await core.close();
    }
});

/** Runs `run` against a server whose core is a stub, with a bare client socket. */
const withStubCore = async (
    openSession: () => ConversationSession,
    run: (
        open: () => Promise<WebSocket>,
        server: ReturnType<typeof endpointServer>,
    ) => Promise<void>,
    signal?: AbortSignal,
): Promise<void> => {
    const server = endpointServer({ core: { openSession }, endpoint, signal });
    const sockets: WebSocket[] = [];

    const open = async (): Promise<WebSocket> => {
        const socket = new WebSocket(`ws://127.0.0.1:${server.addr.port}`);

        sockets.push(socket);
        await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));

        return socket;
    };

    try {
        await run(open, server);
    } finally {
        for (const socket of sockets) socket.close();
        await until(() => sockets.every((socket) => socket.readyState === WebSocket.CLOSED));
        await server.shutdown();
    }
};

const closedSocket = (socket: WebSocket): Promise<number> =>
    new Promise((resolve) =>
        socket.addEventListener("close", (event) => resolve(event.code), { once: true })
    );

const fakeSession = (calls: string[] = []): ConversationSession => ({
    text: (text) => calls.push(`text ${text}`),
    answer: () => calls.push("answer"),
    cancel: () => calls.push("cancel"),
    wake: (wakeWord) => calls.push(`wake ${wakeWord}`),
    audio: (frame) => calls.push(`audio ${frame.length}`),
    endUtterance: () => calls.push("endUtterance"),
    close: () => calls.push("close"),
});

Deno.test("a core that fails to open a session gets error internal and a close, with no welcome", async () => {
    const openSession = () => {
        throw new Error("boom");
    };

    await withStubCore(openSession, async (open) => {
        const socket = await open();
        const messages: CoreMessage[] = [];
        const closed = closedSocket(socket);

        socket.addEventListener("message", (event) => messages.push(JSON.parse(event.data)));
        socket.send(JSON.stringify(helloMessage()));

        assertEquals(await closed, 1011);
        assertEquals(messages.map((m) => m.type === "error" ? m.code : m.type), ["internal"]);
    });
});

Deno.test("closing the socket closes its session", async () => {
    const calls: string[] = [];

    await withStubCore(() => fakeSession(calls), async (open) => {
        const socket = await open();
        const welcomed = new Promise((resolve) =>
            socket.addEventListener("message", resolve, { once: true })
        );

        socket.send(JSON.stringify(helloMessage()));
        await welcomed;
        socket.close();

        await until(() => calls.includes("close"));
    });
});

Deno.test("a text sent right after the hello is handled once the session opens", async () => {
    await withServer(plain, async (connect) => {
        const client = await connect();

        client.send(helloMessage());
        client.send({ type: "text", text: "hi" });
        await client.waitFor((messages) =>
            messages.some((m) => m.type === "turn_state" && m.state === "done")
        );

        assertEquals(client.messages[0].type, "welcome");
    });
});

Deno.test("aborting the signal closes open sockets and ends the server", async () => {
    const controller = new AbortController();

    await withStubCore(() => fakeSession(), async (open, server) => {
        const socket = await open();
        const closed = closedSocket(socket);

        controller.abort();

        assertEquals(await closed, 1001);
        await server.finished;
    }, controller.signal);
});

for (
    const [host, expected] of [
        ["localhost", true],
        ["127.0.0.1", true],
        ["::1", true],
        ["[::1]", true],
        ["127.example.com", false],
        ["0.0.0.0", false],
        ["192.168.1.2", false],
    ] as const
) {
    Deno.test(`"${host}" ${expected ? "is" : "is not"} loopback`, () => {
        assertEquals(isLoopback(host), expected);
    });
}

/** Connects a stub-core socket with a mic and returns what the server sent back as error codes. */
const micSocket = async (
    open: () => Promise<WebSocket>,
    options: { mic?: boolean } = {},
): Promise<{ socket: WebSocket; errors: string[] }> => {
    const socket = await open();
    const errors: string[] = [];
    const welcomed = new Promise((resolve) =>
        socket.addEventListener("message", resolve, { once: true })
    );

    socket.addEventListener("message", (event) => {
        const message: CoreMessage = JSON.parse(event.data);

        if (message.type === "error") errors.push(message.code);
    });
    socket.send(JSON.stringify(helloMessage({
        capabilities: { ...capabilities, mic: options.mic ?? true },
    })));
    await welcomed;

    return { socket, errors };
};

Deno.test("a wake, its frames and utterance_end reach the session in order", async () => {
    const calls: string[] = [];

    await withStubCore(() => fakeSession(calls), async (open) => {
        const { socket, errors } = await micSocket(open);

        socket.send(JSON.stringify({ type: "wake", pre_roll_ms: 250, wake_word: "hey_jarvis" }));
        socket.send(new Uint8Array([1, 2, 3, 4]));
        socket.send(new Uint8Array([5, 6]));
        socket.send(JSON.stringify({ type: "utterance_end" }));
        socket.send(JSON.stringify({ type: "wake", pre_roll_ms: 0 }));
        await until(() => calls.length === 5);

        assertEquals(calls, [
            "wake hey_jarvis",
            "audio 4",
            "audio 2",
            "endUtterance",
            "wake undefined",
        ]);
        assertEquals(errors, []);
    });
});

Deno.test("a second wake keeps the endpoint's stream open", async () => {
    const calls: string[] = [];

    await withStubCore(() => fakeSession(calls), async (open) => {
        const { socket, errors } = await micSocket(open);

        socket.send(JSON.stringify({ type: "wake", pre_roll_ms: 0 }));
        socket.send(JSON.stringify({ type: "wake", pre_roll_ms: 0 }));
        socket.send(new Uint8Array([1, 2]));
        await until(() => calls.length === 3);

        assertEquals(calls, ["wake undefined", "wake undefined", "audio 2"]);
        assertEquals(errors, []);
    });
});

Deno.test("a wake from an endpoint without a mic gets bad_message and reaches no session", async () => {
    const calls: string[] = [];

    await withStubCore(() => fakeSession(calls), async (open) => {
        const { socket, errors } = await micSocket(open, { mic: false });

        socket.send(JSON.stringify({ type: "wake", pre_roll_ms: 0 }));
        await until(() => errors.length === 1);

        assertEquals(errors, ["bad_message"]);
        assertEquals(calls, []);
    });
});

Deno.test("frames before a wake and after utterance_end get bad_message and are dropped", async () => {
    const calls: string[] = [];

    await withStubCore(() => fakeSession(calls), async (open) => {
        const { socket, errors } = await micSocket(open);

        socket.send(new Uint8Array([1, 2]));
        socket.send(JSON.stringify({ type: "wake", pre_roll_ms: 0 }));
        socket.send(JSON.stringify({ type: "utterance_end" }));
        socket.send(new Uint8Array([1, 2]));
        await until(() => errors.length === 2);

        assertEquals(errors, ["bad_message", "bad_message"]);
        assertEquals(calls, ["wake undefined", "endUtterance"]);
    });
});

Deno.test("a frame of an odd length gets bad_message and is dropped", async () => {
    const calls: string[] = [];

    await withStubCore(() => fakeSession(calls), async (open) => {
        const { socket, errors } = await micSocket(open);

        socket.send(JSON.stringify({ type: "wake", pre_roll_ms: 0 }));
        socket.send(new Uint8Array([1, 2, 3]));
        socket.send(new Uint8Array([1, 2]));
        await until(() => calls.length === 2 && errors.length === 1);

        assertEquals(errors, ["bad_message"]);
        assertEquals(calls, ["wake undefined", "audio 2"]);
    });
});

Deno.test("an utterance_end with no utterance open gets bad_message", async () => {
    const calls: string[] = [];

    await withStubCore(() => fakeSession(calls), async (open) => {
        const { socket, errors } = await micSocket(open);

        socket.send(JSON.stringify({ type: "utterance_end" }));
        await until(() => errors.length === 1);

        assertEquals(errors, ["bad_message"]);
        assertEquals(calls, []);
    });
});
