import { assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { defaultModels } from "../brain/brain.ts";
import committed from "../schemas/config.json" with { type: "json" };
import { configJsonSchema, configSchema } from "./schema.ts";

Deno.test("an empty config is valid and gets defaults", () => {
    const config = configSchema.parse({});

    assertEquals(config.log, { level: "info" });
    assertEquals(config.assistant, { name: "Lares", languages: ["en"] });
    assertEquals(config.brain, { default_tier: "fast", models: defaultModels });
    assertEquals(config.confirmations.timeout_s, 30);
    assertEquals(config.conversation, { scope: "device", idle_timeout_min: 240 });
    assertEquals(config.policy, { classes: {}, tools: {} });
    assertEquals(config.endpoint, { host: "127.0.0.1", port: 7770, devices: {} });
    assertEquals(config.speech, {});
    assertEquals(config.tools, { servers: {} });
    assertEquals(config.home_assistant, {
        agent_id: "conversation.home_assistant",
        fast_path: true,
        min_confidence: 0.5,
    });
});

Deno.test("the assistant's name can't be blank", () => {
    assertEquals(
        configSchema.parse({ assistant: { name: " Jeeves " } }).assistant.name,
        "Jeeves",
    );
    assertThrows(() => configSchema.parse({ assistant: { name: " " } }));
});

Deno.test("the assistant's languages are a non-empty list of unique codes", () => {
    const parse = (languages: unknown) => configSchema.parse({ assistant: { languages } });

    assertEquals(parse(["fr", "en"]).assistant.languages, ["fr", "en"]);
    assertEquals(parse(["fil"]).assistant.languages, ["fil"]);
    assertThrows(() => parse([]));
    assertThrows(() => parse(["en", "en"]));
    assertThrows(() => parse(["EN"]));
    assertThrows(() => parse(["e"]));
    assertThrows(() => parse(["fr-FR"]));
});

Deno.test("endpoint port is coerced from a string and kept in range", () => {
    assertEquals(configSchema.parse({ endpoint: { port: "8000" } }).endpoint.port, 8000);
    assertEquals(configSchema.parse({ endpoint: { port: "0" } }).endpoint.port, 0);
    assertThrows(() => configSchema.parse({ endpoint: { port: "65536" } }));
    assertThrows(() => configSchema.parse({ endpoint: { port: "-1" } }));
});

Deno.test("a device token hash must be 64 lowercase hex digits", () => {
    const parse = (token_sha256: string) =>
        configSchema.parse({ endpoint: { devices: { kitchen: { token_sha256 } } } });

    assertEquals(parse("a".repeat(64)).endpoint.devices, {
        kitchen: { token_sha256: "a".repeat(64) },
    });
    assertThrows(() => parse("a".repeat(63)));
    assertThrows(() => parse("A".repeat(64)));
    assertThrows(() => configSchema.parse({ endpoint: { devices: { kitchen: {} } } }));
});

Deno.test("timeout_s is coerced from a string", () => {
    assertEquals(
        configSchema.parse({ confirmations: { timeout_s: "10" } }).confirmations.timeout_s,
        10,
    );
});

Deno.test("timeout_s must be a positive integer", () => {
    assertThrows(() => configSchema.parse({ confirmations: { timeout_s: "0" } }));
    assertThrows(() => configSchema.parse({ confirmations: { timeout_s: "1.5" } }));
    assertThrows(() => configSchema.parse({ confirmations: { timeout_s: "86401" } }));
});

Deno.test("the conversation scope is device or house, and the idle timeout a positive number of minutes", () => {
    const parse = (conversation: unknown) => configSchema.parse({ conversation }).conversation;

    assertEquals(parse({ scope: "house", idle_timeout_min: "30" }), {
        scope: "house",
        idle_timeout_min: 30,
    });
    assertThrows(() => parse({ scope: "room" }));
    assertThrows(() => parse({ idle_timeout_min: "0" }));
    assertThrows(() => parse({ idle_timeout_min: "1.5" }));
    assertThrows(() => parse({ idle_timeout_min: "10081" }));
});

Deno.test("unknown keys fail", () => {
    assertThrows(() => configSchema.parse({ log: { levle: "debug" } }));
    assertThrows(() => configSchema.parse({ nope: {} }));
});

Deno.test("destructive can only be deny", () => {
    configSchema.parse({ policy: { classes: { destructive: "deny" } } });
    assertThrows(() => configSchema.parse({ policy: { classes: { destructive: "allow" } } }));
});

Deno.test("a speech service is a command or a URI", () => {
    const { speech } = configSchema.parse({
        speech: {
            stt: { command: ["uv", "run", "lares-speech", "stt"] },
            tts: { uri: "tcp://127.0.0.1:10200" },
        },
    });

    assertEquals(speech.stt, { command: ["uv", "run", "lares-speech", "stt"] });
    assertEquals(speech.tts, { uri: "tcp://127.0.0.1:10200" });
});

Deno.test("a speech service with both a command and a URI, or neither, says to set one", () => {
    const message = (stt: unknown): string => {
        const result = configSchema.safeParse({ speech: { stt } });

        return result.success ? "" : result.error.issues.map((issue) => issue.message).join("\n");
    };

    assertStringIncludes(message({}), "Set either `command` or `uri`.");
    assertStringIncludes(message({ command: ["a"], uri: "tcp://h:1" }), "not both");
});

Deno.test("a speech service command needs a non-empty program and no empty argument", () => {
    const parse = (command: string[]) => configSchema.parse({ speech: { stt: { command } } });

    parse(["stt"]);
    assertThrows(() => parse([]));
    assertThrows(() => parse([""]));
    assertThrows(() => parse(["stt", ""]));
});

Deno.test("a speech service URI that isn't valid is rejected with the parser's message", () => {
    const result = configSchema.safeParse({ speech: { tts: { uri: "http://host" } } });

    assertEquals(result.success, false);
    assertEquals(result.error?.issues.map((issue) => [issue.path.join("."), issue.message]), [[
        "speech.tts.uri",
        "Invalid service URI http://host: use tcp://host:port or unix:///path.",
    ]]);
});

Deno.test("a speech service takes no other keys", () => {
    assertThrows(() => configSchema.parse({ speech: { stt: { command: ["a"], url: "x" } } }));
    assertThrows(() => configSchema.parse({ speech: { vad: { uri: "tcp://h:1" } } }));
});

Deno.test("Home Assistant needs a url and a token file together", () => {
    const parse = (home_assistant: unknown) => configSchema.parse({ home_assistant });
    const url = "http://homeassistant.local:8123";

    assertEquals(parse({ url, token_file: "/etc/ha-token" }).home_assistant.url, url);
    parse({});
    assertThrows(() => parse({ url }), Error, "token_file");
    assertThrows(() => parse({ token_file: "/etc/ha-token" }), Error, "url");
    assertThrows(() => parse({ url: "not a url", token_file: "/etc/ha-token" }));
});

Deno.test("Home Assistant's fast path takes booleans and the strings true and false", () => {
    const fastPath = (value: unknown) =>
        configSchema.parse({ home_assistant: { fast_path: value } }).home_assistant.fast_path;

    assertEquals([fastPath(true), fastPath(false)], [true, false]);
    assertEquals([fastPath("true"), fastPath("false")], [true, false]);
    assertThrows(() => fastPath("maybe"));
});

Deno.test("Home Assistant's minimum confidence is a number from 0 to 1, also as a string", () => {
    const minimum = (value: unknown) =>
        configSchema.parse({ home_assistant: { min_confidence: value } }).home_assistant
            .min_confidence;

    assertEquals([minimum("0.8"), minimum(0), minimum(1)], [0.8, 0, 1]);
    assertThrows(() => minimum(1.1));
    assertThrows(() => minimum("-0.1"));
});

Deno.test("committed JSON Schema is current", () => {
    assertEquals(
        committed,
        JSON.parse(JSON.stringify(configJsonSchema())),
        "schemas/config.json is stale, run `deno task schemas`",
    );
});

Deno.test("a tool server has defaults, and its names and limits are checked", () => {
    const parse = (server: unknown, name = "desktop") =>
        configSchema.parse({ tools: { servers: { [name]: server } } }).tools.servers;

    assertEquals(parse({ command: ["deno", "run", "server.ts"] }), {
        desktop: { command: ["deno", "run", "server.ts"], env: [], timeout_s: 30, tools: {} },
    });
    assertEquals(
        parse({
            command: ["a"],
            env: ["DBUS_SESSION_BUS_ADDRESS"],
            effect_class: "local_write",
            timeout_s: "60",
            tools: { lock_screen: { effect_class: "read", timeout_s: "5" } },
        }).desktop,
        {
            command: ["a"],
            env: ["DBUS_SESSION_BUS_ADDRESS"],
            effect_class: "local_write",
            timeout_s: 60,
            tools: { lock_screen: { effect_class: "read", timeout_s: 5 } },
        },
    );
    assertThrows(() => parse({}));
    assertThrows(() => parse({ command: [] }));
    assertThrows(() => parse({ command: ["a"], timeout_s: 0 }));
    assertThrows(() => parse({ command: ["a"], timeout_s: 601 }));
    assertThrows(() => parse({ command: ["a"], effect_class: "write" }));
    assertThrows(() => parse({ command: ["a"], tools: { x: { timeout_s: 1.5 } } }));
    assertThrows(() => parse({ command: ["a"], extra: true }));
    assertThrows(() => parse({ command: ["a"] }, "Desktop"));
    assertThrows(() => parse({ command: ["a"] }, "my-server"));
});
