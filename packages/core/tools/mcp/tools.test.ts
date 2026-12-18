import { assertEquals, assertRejects } from "@std/assert";
import type { CallToolResult, Tool as McpTool } from "@modelcontextprotocol/sdk/types";
import { configSchema } from "../../config/schema.ts";
import { type McpCall, type McpServerConfig, mcpTools } from "./tools.ts";

const serverConfig = (server: Record<string, unknown> = {}): McpServerConfig =>
    configSchema.parse({ tools: { servers: { desktop: { command: ["x"], ...server } } } })
        .tools.servers.desktop;

const mcpTool = (overrides: Partial<McpTool> = {}): McpTool => ({
    name: "lock_screen",
    inputSchema: { type: "object", properties: { seconds: { type: "number" } } },
    ...overrides,
});

const convert = (
    tools: McpTool[],
    config: McpServerConfig = serverConfig(),
    call: McpCall = () => Promise.resolve({ content: [] }),
) => mcpTools({ server: "desktop", config, tools, call });

const run = (result: CallToolResult) => {
    const [tool] = convert([mcpTool()], serverConfig(), () => Promise.resolve(result));

    return tool.run({}, { signal: new AbortController().signal, turn_id: "t1" });
};

Deno.test("a tool is named after its server, lowercased and with other characters replaced", () => {
    const names = convert([
        mcpTool({ name: "Lock-Screen" }),
        mcpTool({ name: "get.window2" }),
    ]).map((tool) => tool.name);

    assertEquals(names, ["desktop_lock_screen", "desktop_get_window2"]);
});

Deno.test("a second tool with the same normalised name is skipped", () => {
    const tools = convert([
        mcpTool({ name: "lock-screen", description: "first" }),
        mcpTool({ name: "lock_screen", description: "second" }),
    ]);

    assertEquals(tools.map((tool) => [tool.name, tool.description]), [
        ["desktop_lock_screen", "first"],
    ]);
});

Deno.test("the effect class comes from the tool's config first", () => {
    const config = serverConfig({
        effect_class: "egress",
        tools: { lock_screen: { effect_class: "destructive" } },
    });
    const tool = mcpTool({
        _meta: { "lares/effect_class": "local_write" },
        annotations: { readOnlyHint: true },
    });

    assertEquals(convert([tool], config)[0].effect_class, "destructive");
});

Deno.test("the effect class is then the tool's own _meta, when valid", () => {
    const config = serverConfig({ effect_class: "egress" });
    const meta = (value: unknown) => mcpTool({ _meta: { "lares/effect_class": value } });

    assertEquals(convert([meta("local_write")], config)[0].effect_class, "local_write");
    assertEquals(convert([meta("nonsense")], config)[0].effect_class, "egress");
});

Deno.test("the effect class is then the server's, then read for a read-only hint", () => {
    const readOnly = mcpTool({ annotations: { readOnlyHint: true } });

    assertEquals(
        convert([readOnly], serverConfig({ effect_class: "local_write" }))[0].effect_class,
        "local_write",
    );
    assertEquals(convert([readOnly])[0].effect_class, "read");
    assertEquals(
        convert([mcpTool({ annotations: { readOnlyHint: false } })])[0].effect_class,
        "external_write",
    );
    assertEquals(convert([mcpTool()])[0].effect_class, "external_write");
});

Deno.test("the timeout is the tool's, else the server's, in milliseconds", () => {
    const config = serverConfig({
        timeout_s: 20,
        tools: { lock_screen: { timeout_s: 5 } },
    });
    const tools = convert([mcpTool(), mcpTool({ name: "other" })], config);

    assertEquals(tools.map((tool) => tool.timeout_ms), [5000, 20_000]);
    assertEquals(convert([mcpTool()])[0].timeout_ms, 30_000);
});

Deno.test("the description falls back to the title, then the tool's name", () => {
    const descriptions = convert([
        mcpTool({ name: "a", description: "Described", title: "Titled" }),
        mcpTool({ name: "b", title: "Titled" }),
        mcpTool({ name: "c" }),
        mcpTool({ name: "d", description: "" }),
    ]).map((tool) => tool.description);

    assertEquals(descriptions, ["Described", "Titled", "c", "d"]);
});

Deno.test("the input schema becomes a zod object that checks the input", () => {
    const [tool] = convert([mcpTool({
        inputSchema: {
            type: "object",
            properties: { seconds: { type: "integer" } },
            required: ["seconds"],
        },
    })]);

    assertEquals(tool.input.safeParse({ seconds: 3 }).success, true);
    assertEquals(tool.input.safeParse({ seconds: "3" }).success, false);
    assertEquals(tool.input.safeParse({}).success, false);
    assertEquals(Object.keys(tool.input.shape), ["seconds"]);
});

Deno.test("a tool whose input schema can't be converted or isn't an object is skipped", () => {
    const tools = convert([
        mcpTool({
            name: "bad_ref",
            inputSchema: { type: "object", properties: { a: { $ref: "#/nope" } } },
        }),
        mcpTool({
            name: "array",
            inputSchema: { type: "array" } as unknown as McpTool["inputSchema"],
        }),
        mcpTool({ name: "good" }),
    ]);

    assertEquals(tools.map((tool) => tool.name), ["desktop_good"]);
});

Deno.test("a call passes the tool's own name, the input, the signal and the timeout", async () => {
    const calls: unknown[][] = [];
    const [tool] = convert([mcpTool({ name: "Lock-Screen" })], serverConfig(), (...args) => {
        calls.push(args);

        return Promise.resolve({ content: [{ type: "text", text: "locked" }] });
    });
    const signal = new AbortController().signal;

    const text = await tool.run({ seconds: 2 }, { signal, turn_id: "t1" });

    assertEquals(text, "locked");
    assertEquals(calls, [["Lock-Screen", { seconds: 2 }, signal, 30_000]]);
});

Deno.test("a result joins its text, and names other content as omitted", async () => {
    assertEquals(
        await run({
            content: [
                { type: "text", text: "one" },
                { type: "image", data: "AAAA", mimeType: "image/png" },
                { type: "text", text: "two" },
            ],
        }),
        "one\n[image omitted]\ntwo",
    );
});

Deno.test("a result with no content gives its structured content as JSON", async () => {
    assertEquals(
        await run({ content: [], structuredContent: { locked: true } }),
        '{"locked":true}',
    );
    assertEquals(await run({ content: [] }), "");
    assertEquals(
        await run({
            content: [{ type: "text", text: "text wins" }],
            structuredContent: { a: 1 },
        }),
        "text wins",
    );
});

Deno.test("an error result throws its text", async () => {
    await assertRejects(
        () => run({ isError: true, content: [{ type: "text", text: "no display" }] }),
        Error,
        "no display",
    );
});
