import { Validator } from "@cfworker/json-schema";
import { type CoreMessage, protocolVersion } from "@lares/protocol";
import { assert } from "@std/assert";
import committed from "../../protocol/schemas/endpoint_v1.json" with { type: "json" };
import type { Brain } from "../brain/brain.ts";
import { fakeBrain } from "../brain/fake.ts";
import { type Config, loadConfig } from "../config/load.ts";
import { createCore } from "../core.ts";
import type { ToolGateway } from "../tools/gateway.ts";
import { endpointServer } from "./server.ts";
import { hashToken } from "./token.ts";

/** The device token the test endpoint accepts. */
export const token = "lrs_test-token";

/** The capabilities a test client announces in its hello. */
export const capabilities = {
    text: true,
    mic: false,
    speaker: false,
    screen: false,
    wake_word: false,
    echo_cancellation: "none",
};

/** A default config with an in-memory store. */
export const config: Config = {
    ...await loadConfig({
        env: { HOME: "/nonexistent" },
        readTextFile: () => Promise.reject(new Deno.errors.NotFound()),
    }),
    store: { path: ":memory:" },
};

/** An endpoint on a free loopback port with one device, `kitchen`. */
export const endpoint = {
    host: "127.0.0.1",
    port: 0,
    devices: { kitchen: { token_sha256: await hashToken(token) } },
};

/** The hello of the `kitchen` device, with `overrides` applied. */
export const helloMessage = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    type: "hello",
    v: protocolVersion,
    token,
    device: "kitchen",
    capabilities,
    ...overrides,
});

/** Saves "milk", then lists the notes, and says what both returned. */
export const rememberBrain = (gateway: ToolGateway): Brain => ({
    stream: async function* (turn) {
        const context = { turn_id: turn.turn_id, signal: turn.signal };

        for (const [name, input] of [["remember", { text: "milk" }], ["recall", { query: "" }]]) {
            const result = await gateway.call(name as string, input, context);

            yield result.ok ? result.text : result.error;
        }
    },
});

/** Polls until `condition` holds, and fails the test if it doesn't within `timeoutMs`. */
export const until = async (condition: () => boolean, timeoutMs = 2000): Promise<void> => {
    for (let i = 0; i < timeoutMs / 2 && !condition(); i++) {
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert(condition(), "timed out waiting");
};

/** A test client socket that records what the core sends. */
export type Client = {
    messages: CoreMessage[];
    closed: { code: number } | undefined;
    send: (message: unknown) => void;
    sendRaw: (data: string | Uint8Array<ArrayBuffer>) => void;
    waitFor: (
        condition: (messages: CoreMessage[]) => boolean,
        timeoutMs?: number,
    ) => Promise<void>;
    waitClosed: () => Promise<number>;
};

/** Runs `run` against a server on a free port, then shuts everything down. */
export const withServer = async (
    options: {
        brain?: (gateway: ToolGateway) => Brain;
        helloTimeoutMs?: number;
        config?: Config;
    },
    run: (
        connect: () => Promise<Client>,
        core: ReturnType<typeof createCore>,
        url: string,
    ) => Promise<void>,
): Promise<void> => {
    const core = createCore({ config: options.config ?? config, brain: options.brain });
    const server = endpointServer({ core, endpoint, helloTimeoutMs: options.helloTimeoutMs });
    const url = `ws://127.0.0.1:${server.addr.port}`;
    const sockets: WebSocket[] = [];

    const connect = async (): Promise<Client> => {
        const socket = new WebSocket(url);
        const client: Client = {
            messages: [],
            closed: undefined,
            send: (message) => socket.send(JSON.stringify(message)),
            sendRaw: (data) => socket.send(data),
            waitFor: (condition, timeoutMs) => until(() => condition(client.messages), timeoutMs),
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
        await run(connect, core, url);
    } finally {
        for (const socket of sockets) socket.close();
        await until(() => sockets.every((socket) => socket.readyState === WebSocket.CLOSED));
        await server.shutdown();
        core.close();
    }
};

const validator = new Validator(
    { ...committed, $ref: "#/$defs/core_message" } as ConstructorParameters<typeof Validator>[0],
);

/** Like `withServer`, and fails the test if a message a client received breaks the schema. */
export const withE2eServer = async (
    options: Parameters<typeof withServer>[0],
    run: Parameters<typeof withServer>[1],
): Promise<void> => {
    const clients: Client[] = [];

    await withServer(options, async (connect, core, url) => {
        await run(
            async () => {
                const client = await connect();

                clients.push(client);

                return client;
            },
            core,
            url,
        );
    });

    for (const message of clients.flatMap((client) => client.messages)) {
        const result = validator.validate(message);

        assert(
            result.valid,
            `${JSON.stringify(message)} breaks the schema: ${
                result.errors.map((error) => `${error.instanceLocation}: ${error.error}`).join("; ")
            }`,
        );
    }
};

/** Options for a server whose brain replies "Hello there.". */
export const plain = { brain: () => fakeBrain(() => ["Hello ", "there."]) };

/** Connects a client and waits for the welcome. */
export const connectedClient = async (connect: () => Promise<Client>): Promise<Client> => {
    const client = await connect();

    client.send(helloMessage());
    await client.waitFor((messages) => messages.some((m) => m.type === "welcome"));

    return client;
};
