/**
 * @module
 * The Wyoming event framing and a connection to a service. An event is a JSON header line, then
 * `data_length` bytes of JSON merged over the header's `data`, then `payload_length` bytes.
 */

import { z } from "zod";
import { parseServiceUri } from "./uri.ts";

/** One Wyoming event. */
export type WyomingEvent = {
    type: string;
    data: Record<string, unknown>;
    payload?: Uint8Array;
};

const maxLength = 16 * 1024 * 1024;
const maxHeaderBytes = 1024 * 1024;
const newline = 10;

const length = z.number().int().min(0).max(maxLength).nullish();
const header = z.object({
    type: z.string(),
    data: z.record(z.string(), z.unknown()).nullish(),
    data_length: length,
    payload_length: length,
});
const dataSchema = z.record(z.string(), z.unknown());

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** The bytes of `event` on the wire. */
export const encodeEvent = (event: WyomingEvent): Uint8Array => {
    const data = Object.keys(event.data).length > 0
        ? encoder.encode(JSON.stringify(event.data))
        : new Uint8Array();
    const payload = event.payload ?? new Uint8Array();
    const line = encoder.encode(`${
        JSON.stringify({
            type: event.type,
            data_length: data.length || undefined,
            payload_length: payload.length || undefined,
        })
    }\n`);

    const bytes = new Uint8Array(line.length + data.length + payload.length);
    bytes.set(line);
    bytes.set(data, line.length);
    bytes.set(payload, line.length + data.length);

    return bytes;
};

const parseJson = (bytes: Uint8Array, what: string): unknown => {
    try {
        return JSON.parse(decoder.decode(bytes));
    } catch (error) {
        throw new Error(`Invalid Wyoming ${what}: ${(error as Error).message}`, { cause: error });
    }
};

type Pending = {
    header: z.infer<typeof header>;
    body: Uint8Array;
    filled: number;
};

const parseHeader = (parts: Uint8Array[], size: number): Pending => {
    const line = new Uint8Array(size);
    let offset = 0;

    for (const part of parts) {
        line.set(part, offset);
        offset += part.length;
    }

    const parsed = header.safeParse(parseJson(line, "header"));
    if (!parsed.success) {
        throw new Error(`Invalid Wyoming header: ${z.prettifyError(parsed.error)}`, {
            cause: parsed.error,
        });
    }

    const { data_length, payload_length } = parsed.data;

    return {
        header: parsed.data,
        body: new Uint8Array((data_length ?? 0) + (payload_length ?? 0)),
        filled: 0,
    };
};

const toEvent = ({ header, body }: Pending): WyomingEvent => {
    const dataLength = header.data_length ?? 0;
    let data = header.data ?? {};

    if (dataLength > 0) {
        const parsed = dataSchema.safeParse(parseJson(body.subarray(0, dataLength), "data"));
        if (!parsed.success) {
            throw new Error(`Invalid Wyoming data: ${z.prettifyError(parsed.error)}`, {
                cause: parsed.error,
            });
        }
        data = { ...data, ...parsed.data };
    }

    const payload = body.subarray(dataLength);

    return { type: header.type, data, ...(payload.length > 0 ? { payload } : {}) };
};

/**
 * Reads events from `stream`, however they are split or joined across chunks. It ends at the end of
 * the stream between events, and throws when the stream ends inside one or an event is invalid.
 */
export const decodeEvents = async function* (
    stream: ReadableStream<Uint8Array>,
): AsyncGenerator<WyomingEvent> {
    let lineParts: Uint8Array[] = [];
    let lineSize = 0;
    let pending: Pending | undefined;

    for await (const chunk of stream) {
        let position = 0;

        while (position < chunk.length) {
            if (pending === undefined) {
                const found = chunk.indexOf(newline, position);
                const stop = found < 0 ? chunk.length : found;

                lineParts.push(chunk.slice(position, stop));
                lineSize += stop - position;
                position = found < 0 ? chunk.length : found + 1;

                if (lineSize > maxHeaderBytes) {
                    throw new Error(`A Wyoming header is longer than ${maxHeaderBytes} bytes.`);
                }
                if (found < 0) break;

                pending = parseHeader(lineParts, lineSize);
                lineParts = [];
                lineSize = 0;
            } else {
                const count = Math.min(
                    chunk.length - position,
                    pending.body.length - pending.filled,
                );

                pending.body.set(chunk.subarray(position, position + count), pending.filled);
                pending.filled += count;
                position += count;
            }

            if (pending !== undefined && pending.filled === pending.body.length) {
                const event = toEvent(pending);

                pending = undefined;
                yield event;
            }
        }
    }

    if (pending !== undefined || lineSize > 0) {
        throw new Error("The Wyoming stream ended in the middle of an event.");
    }
};

/** An open connection to a Wyoming service. */
export type WyomingConnection = {
    /** Writes `event` in full. Await it before sending the next one. */
    send: (event: WyomingEvent) => Promise<void>;
    /** The events the service sends, until it closes the connection. Call it once. */
    events: () => AsyncGenerator<WyomingEvent>;
    /** Closes the connection. Calling it again does nothing. */
    close: () => void;
};

/**
 * Connects to the service at `uri` (see `parseServiceUri`). When `signal` aborts, the connection
 * closes and pending sends and reads reject with its reason.
 */
export const connect = async (
    uri: string,
    options: { signal?: AbortSignal } = {},
): Promise<WyomingConnection> => {
    const { signal } = options;
    const address = parseServiceUri(uri);

    signal?.throwIfAborted();

    let conn: Deno.Conn;
    try {
        // Deno.connect has no overload for the union, so narrow it first.
        conn = address.transport === "unix"
            ? await Deno.connect(address)
            : await Deno.connect(address);
    } catch (error) {
        throw new Error(`Can't connect to ${uri}: ${(error as Error).message}`, { cause: error });
    }

    if (signal?.aborted) {
        conn.close();
        throw signal.reason;
    }

    let closed = false;

    const close = (): void => {
        if (closed) return;

        closed = true;
        signal?.removeEventListener("abort", close);

        try {
            conn.close();
        } catch (error) {
            // Deno closes the resource itself when the service ends the stream.
            if (!(error instanceof Deno.errors.BadResource)) throw error;
        }
    };

    signal?.addEventListener("abort", close, { once: true });

    const failure = (error: unknown): unknown => signal?.aborted ? signal.reason : error;

    return {
        send: async (event) => {
            if (closed) throw failure(new Error(`The connection to ${uri} is closed.`));

            const bytes = encodeEvent(event);

            try {
                for (let sent = 0; sent < bytes.length;) {
                    sent += await conn.write(bytes.subarray(sent));
                }
            } catch (error) {
                throw failure(error);
            }
        },
        events: async function* () {
            try {
                yield* decodeEvents(conn.readable);
            } catch (error) {
                throw failure(error);
            }

            if (signal?.aborted) throw signal.reason;
        },
        close,
    };
};
