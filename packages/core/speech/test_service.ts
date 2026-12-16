import { decodeEvents, encodeEvent, type WyomingEvent } from "./wyoming.ts";

/** One client connection to a fake service. */
export type Session = {
    /** Every event read so far. */
    received: WyomingEvent[];
    /** Reads the next event, or `undefined` once the client has closed. */
    next: () => Promise<WyomingEvent | undefined>;
    /** Reads up to and including the first event of `type`, and returns it. */
    until: (type: string) => Promise<WyomingEvent>;
    /** Reads until the client closes the connection. */
    drain: () => Promise<void>;
    send: (...events: WyomingEvent[]) => Promise<void>;
    /** Writes raw bytes, for broken events. */
    sendRaw: (bytes: Uint8Array) => Promise<void>;
    /** Closes the connection from the service's side. */
    close: () => void;
};

/** A fake Wyoming service on a loopback port. */
export type Service = {
    uri: string;
    sessions: Session[];
    /** Resolves when every session's handler has returned, and throws what a handler threw. */
    settled: (timeoutMs?: number) => Promise<void>;
};

const closeConn = (conn: Deno.Conn): void => {
    try {
        conn.close();
    } catch (error) {
        if (!(error instanceof Deno.errors.BadResource)) throw error;
    }
};

const openSession = (conn: Deno.Conn): Session => {
    const events = decodeEvents(conn.readable);
    const received: WyomingEvent[] = [];

    const next = async (): Promise<WyomingEvent | undefined> => {
        const result = await events.next();
        if (result.done) return undefined;

        received.push(result.value);

        return result.value;
    };

    const sendRaw = async (bytes: Uint8Array): Promise<void> => {
        for (let sent = 0; sent < bytes.length;) sent += await conn.write(bytes.subarray(sent));
    };

    return {
        received,
        next,
        until: async (type) => {
            for (let event = await next(); event; event = await next()) {
                if (event.type === type) return event;
            }

            throw new Error(`The client closed the connection before sending ${type}.`);
        },
        drain: async () => {
            while (await next());
        },
        send: async (...toSend) => {
            for (const event of toSend) await sendRaw(encodeEvent(event));
        },
        sendRaw,
        close: () => closeConn(conn),
    };
};

/** Runs `run` against a fake service that calls `handler` for each connection, then shuts it down. */
export const withService = async (
    handler: (session: Session) => Promise<void>,
    run: (service: Service) => Promise<void>,
): Promise<void> => {
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const conns: Deno.Conn[] = [];
    const sessions: Session[] = [];
    const handled: Promise<void>[] = [];
    const errors: unknown[] = [];
    let closing = false;

    const accepting = (async () => {
        for await (const conn of listener) {
            const session = openSession(conn);

            conns.push(conn);
            sessions.push(session);
            handled.push(
                handler(session).catch((error: unknown) => {
                    // The shutdown below interrupts a handler that is still reading.
                    if (closing && error instanceof Deno.errors.Interrupted) return;

                    errors.push(error);
                }),
            );
        }
    })();

    const settled = async (timeoutMs = 2000): Promise<void> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(
                () => reject(new Error("timed out waiting for the service")),
                timeoutMs,
            );
        });

        try {
            await Promise.race([Promise.all(handled), timeout]);
        } finally {
            clearTimeout(timer);
        }

        if (errors.length > 0) throw errors[0];
    };

    try {
        await run({
            uri: `tcp://127.0.0.1:${(listener.addr as Deno.NetAddr).port}`,
            sessions,
            settled,
        });
    } finally {
        closing = true;
        listener.close();
        for (const conn of conns) closeConn(conn);
        await accepting;
        await Promise.all(handled);
    }

    if (errors.length > 0) throw errors[0];
};
