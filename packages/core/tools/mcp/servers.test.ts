import { assertEquals, assertRejects } from "@std/assert";
import { z } from "zod";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport";
import { configSchema } from "../../config/schema.ts";
import { InMemoryTransport, McpServer } from "./sdk.ts";
import { startMcpServers, stdioEnv } from "./servers.ts";

const servers = (...names: string[]) =>
    configSchema.parse({
        tools: { servers: Object.fromEntries(names.map((name) => [name, { command: ["x"] }])) },
    }).tools.servers;

const fixture = (): McpServer => {
    const server = new McpServer({ name: "fixture", version: "1.0.0" });

    server.registerTool(
        "Echo-Text",
        {
            description: "Echoes the text.",
            inputSchema: { text: z.string() },
            annotations: { readOnlyHint: true },
        },
        ({ text }: { text: string }) => ({ content: [{ type: "text" as const, text }] }),
    );
    server.registerTool("fail", { description: "Always fails." }, () => ({
        isError: true,
        content: [{ type: "text" as const, text: "broke" }],
    }));

    return server;
};

/** Pairs each server name with an in-memory server, which connects when `serve` is called. */
const memoryServers = (names: string[]) => {
    const pairs = Object.fromEntries(
        names.map((name) => [name, InMemoryTransport.createLinkedPair()]),
    );
    const mcpServers = Object.fromEntries(names.map((name) => [name, fixture()]));

    return {
        transport: (name: string): Transport => pairs[name][0],
        serve: (name: string) => mcpServers[name].connect(pairs[name][1]),
        server: (name: string) => mcpServers[name],
    };
};

const context = () => ({ signal: new AbortController().signal, turn_id: "t1" });

Deno.test("the tools of a connected server appear once it is ready", async () => {
    const memory = memoryServers(["desktop"]);
    await memory.serve("desktop");

    const mcp = startMcpServers(servers("desktop"), { transport: memory.transport });
    await mcp.ready;

    assertEquals(
        mcp.tools().map((tool) => [tool.name, tool.effect_class]),
        [["desktop_echo_text", "read"], ["desktop_fail", "external_write"]],
    );

    await mcp.close();
});

Deno.test("startMcpServers returns before a slow server has connected", async () => {
    const memory = memoryServers(["desktop"]);
    const mcp = startMcpServers(servers("desktop"), { transport: memory.transport });

    assertEquals(mcp.tools(), []);

    await memory.serve("desktop");
    await mcp.ready;

    assertEquals(mcp.tools().length, 2);

    await mcp.close();
});

Deno.test("a call goes through the server and returns its text, or throws its error", async () => {
    const memory = memoryServers(["desktop"]);
    await memory.serve("desktop");
    const mcp = startMcpServers(servers("desktop"), { transport: memory.transport });
    await mcp.ready;
    const [echo, fail] = mcp.tools();

    assertEquals(await echo.run({ text: "hello" }, context()), "hello");
    await assertRejects(() => fail.run({}, context()), Error, "broke");

    await mcp.close();
});

Deno.test("a server whose transport closes loses its tools, and a failed one never has any", async () => {
    const memory = memoryServers(["desktop", "media"]);
    await memory.serve("desktop");
    await memory.serve("media");
    let brokenClosed = 0;
    const broken: Transport = {
        start: () => Promise.reject(new Error("no binary")),
        send: () => Promise.resolve(),
        close: () => {
            brokenClosed++;

            return Promise.resolve();
        },
    };
    const mcp = startMcpServers(servers("desktop", "media", "broken"), {
        transport: (name) => name === "broken" ? broken : memory.transport(name),
    });
    await mcp.ready;

    assertEquals(mcp.tools().map((tool) => tool.name).sort(), [
        "desktop_echo_text",
        "desktop_fail",
        "media_echo_text",
        "media_fail",
    ]);

    assertEquals(brokenClosed > 0, true);

    await memory.server("desktop").close();

    assertEquals(mcp.tools().map((tool) => tool.name).sort(), [
        "media_echo_text",
        "media_fail",
    ]);

    await mcp.close();
});

Deno.test("a call in flight when the server closes rejects", async () => {
    const memory = memoryServers(["desktop"]);
    const slow = memory.server("desktop");
    const started = Promise.withResolvers<void>();
    slow.registerTool("hang", { description: "Never answers." }, () => {
        started.resolve();

        return new Promise(() => {});
    });
    await memory.serve("desktop");
    const mcp = startMcpServers(servers("desktop"), { transport: memory.transport });
    await mcp.ready;
    const hang = mcp.tools()[2];

    assertEquals(hang.name, "desktop_hang");

    const running = hang.run({}, context());
    await started.promise;
    await slow.close();

    await assertRejects(() => running);
    await mcp.close();
});

Deno.test("close ends the connections and empties the tools", async () => {
    const memory = memoryServers(["desktop"]);
    await memory.serve("desktop");
    const closed = Promise.withResolvers<void>();
    memory.server("desktop").server.onclose = () => closed.resolve();
    const mcp = startMcpServers(servers("desktop"), { transport: memory.transport });
    await mcp.ready;

    await mcp.close();
    await closed.promise;

    assertEquals(mcp.tools(), []);
});

Deno.test("close waits for a server that is still connecting, then closes it", async () => {
    const memory = memoryServers(["desktop"]);
    const closed = Promise.withResolvers<void>();
    memory.server("desktop").server.onclose = () => closed.resolve();
    const mcp = startMcpServers(servers("desktop"), { transport: memory.transport });

    const closing = mcp.close();
    await memory.serve("desktop");
    await closing;
    await closed.promise;
    await mcp.ready;

    assertEquals(mcp.tools(), []);
});

Deno.test("close does not wait for a server that never answers initialize", async () => {
    const [silent] = InMemoryTransport.createLinkedPair();
    const mcp = startMcpServers(servers("desktop"), { transport: () => silent });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const started = performance.now();

    await mcp.close();
    await mcp.ready;

    assertEquals(performance.now() - started < 1000, true);
    assertEquals(mcp.tools(), []);
});

Deno.test("a server that fails to connect settles ready with no tools and a closed client", async () => {
    let closed = 0;
    const broken: Transport = {
        start: () => Promise.reject(new Error("no binary")),
        send: () => Promise.resolve(),
        close: () => {
            closed++;

            return Promise.resolve();
        },
    };
    const mcp = startMcpServers(servers("broken"), { transport: () => broken });

    await mcp.ready;

    assertEquals(mcp.tools(), []);
    assertEquals(closed > 0, true);

    await mcp.close();
});

Deno.test("aborting the signal of a call rejects it while the server is still working", async () => {
    const memory = memoryServers(["desktop"]);
    const started = Promise.withResolvers<void>();
    memory.server("desktop").registerTool("hang", { description: "Never answers." }, () => {
        started.resolve();

        return new Promise(() => {});
    });
    await memory.serve("desktop");
    const mcp = startMcpServers(servers("desktop"), { transport: memory.transport });
    await mcp.ready;
    const controller = new AbortController();
    const running = mcp.tools()[2].run({}, { signal: controller.signal, turn_id: "t1" });
    await started.promise;

    const aborted = performance.now();

    controller.abort(new Error("stop"));

    await assertRejects(() => running);
    // The call's own timeout is 30 s, so only the signal can end it this fast.
    assertEquals(performance.now() - aborted < 1000, true);
    await mcp.close();
});

Deno.test("a child process gets the defaults and the listed variables that are set, nothing else", () => {
    const env = { TOKEN: "abc", EMPTY: "", OTHER: "x" };

    const passed = stdioEnv(["TOKEN", "EMPTY", "MISSING"], env, { PATH: "/bin" });

    assertEquals(passed, { PATH: "/bin", TOKEN: "abc", EMPTY: "" });
});
