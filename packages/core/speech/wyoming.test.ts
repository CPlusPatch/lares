import { assert, assertEquals, assertRejects } from "@std/assert";
import { withService } from "./test_service.ts";
import { connect, decodeEvents, encodeEvent, type WyomingEvent } from "./wyoming.ts";

const encoder = new TextEncoder();

const streamOf = (...chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
    ReadableStream.from(chunks);

const collect = async (stream: ReadableStream<Uint8Array>): Promise<WyomingEvent[]> => {
    const events: WyomingEvent[] = [];

    for await (const event of decodeEvents(stream)) events.push(event);

    return events;
};

const raw = (header: unknown, body = new Uint8Array()): Uint8Array => {
    const line = encoder.encode(`${JSON.stringify(header)}\n`);

    return new Uint8Array([...line, ...body]);
};

const join = (...parts: Uint8Array[]): Uint8Array => new Uint8Array(parts.flatMap((p) => [...p]));

const events: WyomingEvent[] = [
    {
        type: "audio-chunk",
        data: { rate: 16000, width: 2, channels: 1 },
        payload: new Uint8Array([1, 2, 3, 4]),
    },
    { type: "synthesize-stop", data: {} },
    { type: "transcript", data: { text: 'héllo "wörld"\n' } },
    { type: "audio-chunk", data: {}, payload: new Uint8Array([0, 10, 10, 255]) },
];

Deno.test("an event is a header line, then its data, then its payload", () => {
    const bytes = encodeEvent(events[0]);
    const newline = bytes.indexOf(10);
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(0, newline)));
    const data = '{"rate":16000,"width":2,"channels":1}';

    assertEquals(header, { type: "audio-chunk", data_length: data.length, payload_length: 4 });
    assertEquals(new TextDecoder().decode(bytes.subarray(newline + 1, -4)), data);
    assertEquals([...bytes.subarray(-4)], [1, 2, 3, 4]);
    assertEquals(new TextDecoder().decode(encodeEvent(events[1])), '{"type":"synthesize-stop"}\n');
});

Deno.test("events split at every byte boundary decode the same", async () => {
    const bytes = join(...events.map(encodeEvent));

    for (let split = 0; split <= bytes.length; split++) {
        assertEquals(
            await collect(streamOf(bytes.slice(0, split), bytes.slice(split))),
            events,
            `split at ${split}`,
        );
    }
});

Deno.test("events sent one byte at a time decode the same", async () => {
    const bytes = join(...events.map(encodeEvent));

    assertEquals(
        await collect(streamOf(...[...bytes].map((byte) => new Uint8Array([byte])))),
        events,
    );
});

Deno.test("events coalesced into one chunk decode the same", async () => {
    assertEquals(await collect(streamOf(join(...events.map(encodeEvent)))), events);
});

Deno.test("a large payload in small chunks decodes whole", async () => {
    const payload = new Uint8Array(8 * 1024 * 1024).map((_, i) => i % 251);
    const bytes = encodeEvent({ type: "audio-chunk", data: {}, payload });
    const chunks: Uint8Array[] = [];

    for (let i = 0; i < bytes.length; i += 4096) chunks.push(bytes.subarray(i, i + 4096));

    const [event] = await collect(streamOf(...chunks));

    assertEquals(event.payload?.length, payload.length);
    assert(event.payload?.every((byte, i) => byte === payload[i]));
});

Deno.test("the header's own data is merged under the data bytes", async () => {
    const data = encoder.encode('{"b":2,"c":3}');
    const bytes = raw({ type: "x", data: { a: 1, b: 1 }, data_length: data.length }, data);

    assertEquals(await collect(streamOf(bytes)), [{ type: "x", data: { a: 1, b: 2, c: 3 } }]);
});

Deno.test("a header with no lengths and an empty stream decode", async () => {
    assertEquals(await collect(streamOf(raw({ type: "ping" }))), [{ type: "ping", data: {} }]);
    assertEquals(await collect(streamOf()), []);
});

Deno.test("a stream that ends inside an event throws", async () => {
    const bytes = encodeEvent(events[0]);

    for (const cut of [1, bytes.indexOf(10), bytes.indexOf(10) + 3, bytes.length - 1]) {
        await assertRejects(
            () => collect(streamOf(join(encodeEvent(events[1]), bytes.subarray(0, cut)))),
            Error,
            "middle of an event",
        );
    }
});

Deno.test("an event that is complete before the stream breaks is still delivered", async () => {
    const received: WyomingEvent[] = [];
    const stream = streamOf(encodeEvent(events[1]), encoder.encode('{"type"'));

    await assertRejects(
        async () => {
            for await (const event of decodeEvents(stream)) received.push(event);
        },
        Error,
        "middle of an event",
    );
    assertEquals(received, [events[1]]);
});

Deno.test("a header with a bad length, type or JSON throws", async () => {
    const max = 16 * 1024 * 1024;
    const bad: [string, Uint8Array][] = [
        ["payload over the cap", raw({ type: "x", payload_length: max + 1 })],
        ["data over the cap", raw({ type: "x", data_length: max + 1 })],
        ["negative", raw({ type: "x", payload_length: -1 })],
        ["fraction", raw({ type: "x", data_length: 1.5 })],
        ["string length", raw({ type: "x", payload_length: "4" })],
        ["no type", raw({ data_length: 0 })],
        ["not an object", raw([1])],
        ["not JSON", encoder.encode("hello\n")],
        ["empty line", encoder.encode("\n")],
        ["data not an object", raw({ type: "x", data_length: 2 }, encoder.encode("[]"))],
        ["data not JSON", raw({ type: "x", data_length: 2 }, encoder.encode("{x"))],
    ];

    for (const [name, bytes] of bad) {
        await assertRejects(() => collect(streamOf(bytes)), Error, "Invalid Wyoming", name);
    }
});

Deno.test("a header line over 1 MiB throws without waiting for its end", async () => {
    const block = new Uint8Array(512 * 1024).fill(32);

    await assertRejects(
        () => collect(streamOf(block, block, new Uint8Array(1).fill(32))),
        Error,
        "longer than",
    );
});

Deno.test("a payload at the cap is accepted", async () => {
    const max = 16 * 1024 * 1024;
    const [event] = await collect(
        streamOf(raw({ type: "x", payload_length: max }, new Uint8Array(max))),
    );

    assertEquals(event.payload?.length, max);
});

Deno.test("a connection sends events and reads them back, in pieces or whole", async () => {
    await withService(async (session) => {
        await session.send(events[0], events[1]);
        await session.sendRaw(encodeEvent(events[2]).subarray(0, 5));
        await session.sendRaw(encodeEvent(events[2]).subarray(5));
        await session.drain();
    }, async (service) => {
        const connection = await connect(service.uri);

        try {
            await connection.send(events[3]);
            await connection.send(events[1]);

            const received: WyomingEvent[] = [];
            for await (const event of connection.events()) {
                received.push(event);
                if (received.length === 3) break;
            }

            assertEquals(received, events.slice(0, 3));
        } finally {
            connection.close();
        }

        await service.settled();
        assertEquals(service.sessions[0].received, [events[3], events[1]]);
    });
});

Deno.test("a connection's events end when the service closes it, and throw if mid-event", async () => {
    await withService(async (session) => {
        await session.send(events[1]);
        session.close();
    }, async (service) => {
        const connection = await connect(service.uri);

        try {
            assertEquals(await Array.fromAsync(connection.events()), [events[1]]);
        } finally {
            connection.close();
        }
    });

    await withService(async (session) => {
        await session.sendRaw(encodeEvent(events[0]).subarray(0, 10));
        session.close();
    }, async (service) => {
        const connection = await connect(service.uri);

        try {
            await assertRejects(
                () => Array.fromAsync(connection.events()),
                Error,
                "middle of an event",
            );
        } finally {
            connection.close();
        }
    });
});

Deno.test("close can be called twice, and sending after it rejects", async () => {
    await withService(async (session) => await session.drain(), async (service) => {
        const connection = await connect(service.uri);

        connection.close();
        connection.close();

        await assertRejects(() => connection.send(events[1]), Error, "closed");
        await service.settled();
    });
});

Deno.test("an already aborted signal rejects without connecting", async () => {
    await withService(async () => {}, async (service) => {
        const reason = new Error("never mind");

        await assertRejects(
            () => connect(service.uri, { signal: AbortSignal.abort(reason) }),
            Error,
            "never mind",
        );
        assertEquals(service.sessions.length, 0);
    });
});

Deno.test("aborting rejects a pending read with the reason and closes the connection", async () => {
    await withService(async (session) => await session.drain(), async (service) => {
        const controller = new AbortController();
        const connection = await connect(service.uri, { signal: controller.signal });
        const reading = Array.fromAsync(connection.events());

        controller.abort(new Error("cancelled"));

        await assertRejects(() => reading, Error, "cancelled");
        await service.settled();
    });
});

Deno.test("aborting rejects a pending send with the reason", async () => {
    await withService(async (session) => {
        await assertRejects(() => session.drain(), Error, "middle of an event");
    }, async (service) => {
        const controller = new AbortController();
        const connection = await connect(service.uri, { signal: controller.signal });
        // Bigger than the socket buffers, so the write is still pending when the abort comes.
        const sending = connection.send({
            type: "audio-chunk",
            data: {},
            payload: new Uint8Array(15 * 1024 * 1024),
        });

        controller.abort(new Error("cancelled"));

        await assertRejects(() => sending, Error, "cancelled");
        await assertRejects(() => connection.send(events[1]), Error, "cancelled");
        await service.settled();
    });
});

Deno.test("closing removes the abort listener", async () => {
    await withService(async (session) => await session.drain(), async (service) => {
        const controller = new AbortController();
        const added: string[] = [];
        const removed: string[] = [];
        const { signal } = controller;
        const add = signal.addEventListener.bind(signal);
        const remove = signal.removeEventListener.bind(signal);

        signal.addEventListener = (type: string, ...rest: unknown[]) => {
            added.push(type);
            (add as (...args: unknown[]) => void)(type, ...rest);
        };
        signal.removeEventListener = (type: string, ...rest: unknown[]) => {
            removed.push(type);
            (remove as (...args: unknown[]) => void)(type, ...rest);
        };

        const connection = await connect(service.uri, { signal });

        connection.close();

        assertEquals(added, ["abort"]);
        assertEquals(removed, ["abort"]);
    });
});

Deno.test("a connection failure names the URI and keeps the cause", async () => {
    const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const { port } = listener.addr as Deno.NetAddr;

    listener.close();

    const uri = `tcp://127.0.0.1:${port}`;
    const error = await assertRejects(() => connect(uri), Error, uri);

    assert(error.cause instanceof Error);
});

Deno.test("a bad URI rejects before connecting", async () => {
    await assertRejects(() => connect("http://localhost"), Error, "Invalid service URI");
});
