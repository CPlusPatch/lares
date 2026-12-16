import { type CoreMessage, protocolVersion } from "@lares/protocol";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { Brain } from "../brain/brain.ts";
import { fakeBrain } from "../brain/fake.ts";
import { loadConfig } from "../config/load.ts";
import { createCore } from "../core.ts";
import type { ToolGateway } from "../tools/gateway.ts";
import type { ConversationSession } from "../conversation/runner.ts";
import { endpointServer, isLoopback } from "./server.ts";
import { hashToken } from "./token.ts";

const token = "lrs_test-token";
const capabilities = {
    text: true,
    mic: false,
    speaker: false,
    screen: false,
    wake_word: false,
    echo_cancellation: "none",
};

const config = {
    ...await loadConfig({
        env: { HOME: "/nonexistent" },
        readTextFile: () => Promise.reject(new Deno.errors.NotFound()),
    }),
    store: { path: ":memory:" },
};
const endpoint = {
    host: "127.0.0.1",
    port: 0,
    devices: { kitchen: { token_sha256: await hashToken(token) } },
};

const helloMessage = (overrides: Record<string, unknown> = {}) => ({
    type: "hello",
    v: protocolVersion,
    token,
    device: "kitchen",
    capabilities,
    ...overrides,
});

/** Saves "milk", then lists the notes, and says what both returned. */
const rememberBrain = (gateway: ToolGateway): Brain => ({
    stream: async function* (turn) {
        const context = { turn_id: turn.turn_id, signal: turn.signal };

        for (const [name, input] of [["remember", { text: "milk" }], ["recall", { query: "" }]]) {
            const result = await gateway.call(name as string, input, context);

            yield result.ok ? result.text : result.error;
        }
    },
});

const until = async (condition: () => boolean): Promise<void> => {
    for (let i = 0; i < 1000 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert(condition(), "timed out waiting");
};

type Client = {
    messages: CoreMessage[];
    closed: { code: number } | undefined;
    send: (message: unknown) => void;
    sendRaw: (data: string | Uint8Array<ArrayBuffer>) => void;
    waitFor: (condition: (messages: CoreMessage[]) => boolean) => Promise<void>;
    waitClosed: () => Promise<number>;
};

/** Runs `run` against a server on a free port, then shuts everything down. */
const withServer = async (
    options: { brain: (gateway: ToolGateway) => Brain; helloTimeoutMs?: number },
    run: (
        connect: () => Promise<Client>,
        core: ReturnType<typeof createCore>,
    ) => Promise<void>,
): Promise<void> => {
    const core = createCore({ config, brain: options.brain });
    const server = endpointServer({ core, endpoint, helloTimeoutMs: options.helloTimeoutMs });
    const sockets: WebSocket[] = [];

    const connect = async (): Promise<Client> => {
        const socket = new WebSocket(`ws://127.0.0.1:${server.addr.port}`);
        const client: Client = {
            messages: [],
            closed: undefined,
            send: (message) => socket.send(JSON.stringify(message)),
            sendRaw: (data) => socket.send(data),
            waitFor: (condition) => until(() => condition(client.messages)),
            waitClosed: async () => {
                await until(() => client.closed !== undefined);

                return client.closed?.code ?? 0;
            },
        };

        sockets.push(socket);
        socket.addEventListener("message", (event) => client.messages.push(JSON.parse(event.data)));
        socket.addEventListener("close", (event) => client.closed = { code: event.code });
        await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));

        return client;
    };

    try {
        await run(connect, core);
    } finally {
        for (const socket of sockets) socket.close();
        await until(() => sockets.every((socket) => socket.readyState === WebSocket.CLOSED));
        await server.shutdown();
        core.close();
    }
};

const plain = { brain: () => fakeBrain(() => ["Hello ", "there."]) };

const connectedClient = async (connect: () => Promise<Client>): Promise<Client> => {
    const client = await connect();

    client.send(helloMessage());
    await client.waitFor((messages) => messages.some((m) => m.type === "welcome"));

    return client;
};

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

Deno.test("bad JSON, a binary frame and a second hello get bad_message and the connection stays", async () => {
    await withServer(plain, async (connect) => {
        const client = await connectedClient(connect);

        client.sendRaw("{nope");
        client.sendRaw(new Uint8Array([1, 2, 3]));
        client.send({ type: "text" });
        client.send(helloMessage());
        await client.waitFor((messages) => messages.length === 5);

        assertEquals(client.messages.slice(1).map((m) => m.type === "error" && m.code), [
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

Deno.test("a plain HTTP request gets 426", async () => {
    const core = createCore({ config, brain: plain.brain });
    const server = endpointServer({ core, endpoint });

    try {
        const response = await fetch(`http://127.0.0.1:${server.addr.port}`);
        await response.body?.cancel();

        assertEquals(response.status, 426);
    } finally {
        await server.shutdown();
        core.close();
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
