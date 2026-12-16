import { getLogger } from "@logtape/logtape";
import {
    type CoreMessage,
    endpointMessage,
    type ErrorCode,
    hello,
    protocolVersion,
} from "@lares/protocol";
import type { Config } from "../config/load.ts";
import type { Core } from "../core.ts";
import type { ConversationSession } from "../conversation/runner.ts";
import { findDevice } from "./token.ts";

const logger = getLogger(["lares", "endpoint"]);

/** WebSocket close codes: a policy failure, and a protocol failure. */
const policyViolation = 1008;
const protocolError = 1002;

export const isLoopback = (host: string): boolean =>
    host === "localhost" || host === "::1" || host === "[::1]" || /^127(\.\d{1,3}){3}$/.test(host);

/** The JSON in a text frame, or `undefined` for a binary frame or invalid JSON. */
const parseFrame = (data: unknown): unknown => {
    if (typeof data !== "string") return undefined;

    try {
        return JSON.parse(data);
    } catch {
        return undefined;
    }
};

type Connection =
    | { readonly phase: "hello" }
    | { readonly phase: "ready"; readonly session: ConversationSession }
    | { readonly phase: "closed" };

const connect = (
    socket: WebSocket,
    options: { core: Pick<Core, "openSession">; endpoint: Config["endpoint"] },
    helloTimeoutMs: number,
): void => {
    let connection: Connection = { phase: "hello" };
    let queue: Promise<void> = Promise.resolve();

    const send = (message: CoreMessage): void => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
    };

    const sendError = (code: ErrorCode, message: string): void =>
        send({ type: "error", code, message });

    const end = (): void => {
        clearTimeout(helloTimer);
        if (connection.phase === "ready") connection.session.close();
        connection = { phase: "closed" };
    };

    const reject = (close: number, code: ErrorCode, message: string): void => {
        sendError(code, message);
        socket.close(close, code);
        end();
    };

    const helloTimer = setTimeout(() => {
        if (connection.phase !== "hello") return;

        logger.warning("No hello within {helloTimeoutMs} ms", { helloTimeoutMs });
        socket.close(policyViolation, "hello timeout");
        end();
    }, helloTimeoutMs);

    const handleHello = async (value: unknown): Promise<void> => {
        const { type, v } = (typeof value === "object" && value !== null ? value : {}) as {
            type?: unknown;
            v?: unknown;
        };

        if (type === "hello" && v !== undefined && v !== protocolVersion) {
            return reject(
                protocolError,
                "unsupported_version",
                `Protocol version ${protocolVersion} is required.`,
            );
        }

        const parsed = hello.safeParse(value);
        if (!parsed.success) {
            return reject(protocolError, "bad_message", "The first message must be a hello.");
        }

        clearTimeout(helloTimer);

        const { token, device, capabilities } = parsed.data;
        const known = await findDevice(options.endpoint.devices, token);
        if (connection.phase === "closed") return;

        if (known === undefined || known !== device) {
            logger.warning("Rejected a hello from device {device}", { device });

            return reject(policyViolation, "unauthorized", "Unknown token or device.");
        }

        const session_id = crypto.randomUUID();
        const sendAudio = capabilities.speaker
            ? (audio: Uint8Array): void => {
                if (socket.readyState === WebSocket.OPEN) socket.send(audio);
            }
            : undefined;

        connection = { phase: "ready", session: options.core.openSession({ send, sendAudio }) };
        send({ type: "welcome", v: protocolVersion, session_id });
        logger.info("Device {device} connected as session {session_id}", {
            device,
            session_id,
            capabilities,
        });
    };

    const handleMessage = (session: ConversationSession, value: unknown): void => {
        const parsed = endpointMessage.safeParse(value);
        if (!parsed.success) return sendError("bad_message", "Not a valid message.");

        const message = parsed.data;
        switch (message.type) {
            case "text":
                return session.text(message.text);
            case "confirmation_answer":
                return session.answer(message.confirmation_id, message.approved);
            case "cancel":
                return session.cancel(message.turn_id);
            case "hello":
                return sendError("bad_message", "Already connected.");
            case "wake":
            case "utterance_end":
                return sendError("bad_message", "Voice input isn't supported yet.");
        }
    };

    const onMessage = async (data: unknown): Promise<void> => {
        const value = parseFrame(data);

        switch (connection.phase) {
            case "hello":
                if (value === undefined) {
                    return reject(protocolError, "bad_message", "Send a hello as JSON text first.");
                }

                return await handleHello(value);
            case "ready":
                return handleMessage(connection.session, value);
            case "closed":
                return;
        }
    };

    socket.addEventListener("message", (event) => {
        // Messages run in order, since a hello takes a moment to check.
        queue = queue.then(() => onMessage(event.data)).catch((error) => {
            logger.error("Failed to handle a message: {error}", { error });
            sendError("internal", "Something went wrong.");

            if (connection.phase === "ready") return;

            socket.close(1011, "internal");
            end();
        });
    });
    socket.addEventListener("error", (event) => {
        logger.warning("Socket error: {message}", { message: (event as ErrorEvent).message });
        end();
    });
    socket.addEventListener("close", end);
};

/** The gateway: a WebSocket server that authenticates devices and drives conversation sessions. */
export const endpointServer = (options: {
    core: Pick<Core, "openSession">;
    endpoint: Config["endpoint"];
    helloTimeoutMs?: number;
    signal?: AbortSignal;
}): { addr: Deno.NetAddr; finished: Promise<void>; shutdown: () => Promise<void> } => {
    const { host, port } = options.endpoint;
    const sockets = new Set<WebSocket>();

    const closeSockets = (): void => {
        for (const socket of sockets) socket.close(1001, "server shutting down");
    };

    const server = Deno.serve({
        hostname: host,
        port,
        onListen() {},
        signal: options.signal,
    }, (request) => {
        if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
            return new Response("Connect with a WebSocket.", {
                status: 426,
                headers: { upgrade: "websocket" },
            });
        }

        const { socket, response } = Deno.upgradeWebSocket(request);

        sockets.add(socket);
        socket.addEventListener("close", () => sockets.delete(socket));
        connect(socket, options, options.helloTimeoutMs ?? 10_000);

        return response;
    });

    options.signal?.addEventListener("abort", closeSockets, { once: true });

    const { addr } = server;
    if (addr.transport !== "tcp") throw new Error(`Unexpected address ${addr.transport}`);

    if (!isLoopback(host)) {
        logger.warning("Listening on {host} without TLS: device tokens travel in clear text", {
            host,
        });
    }
    logger.info("Endpoint gateway listening on {hostname}:{port}", {
        hostname: addr.hostname,
        port: addr.port,
    });

    return {
        addr,
        finished: server.finished,
        shutdown: async () => {
            closeSockets();
            await server.shutdown();
        },
    };
};
