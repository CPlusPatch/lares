import { assertEquals, assertThrows } from "@std/assert";
import { defaultModels } from "../brain/brain.ts";
import committed from "../schemas/config.json" with { type: "json" };
import { configJsonSchema, configSchema } from "./schema.ts";

Deno.test("an empty config is valid and gets defaults", () => {
    const config = configSchema.parse({});

    assertEquals(config.log, { level: "info" });
    assertEquals(config.brain, { default_tier: "fast", models: defaultModels });
    assertEquals(config.confirmations.timeout_s, 30);
    assertEquals(config.policy, { classes: {}, tools: {} });
    assertEquals(config.endpoint, { host: "127.0.0.1", port: 7770, devices: {} });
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

Deno.test("unknown keys fail", () => {
    assertThrows(() => configSchema.parse({ log: { levle: "debug" } }));
    assertThrows(() => configSchema.parse({ nope: {} }));
});

Deno.test("destructive can only be deny", () => {
    configSchema.parse({ policy: { classes: { destructive: "deny" } } });
    assertThrows(() => configSchema.parse({ policy: { classes: { destructive: "allow" } } }));
});

Deno.test("committed JSON Schema is current", () => {
    assertEquals(
        committed,
        JSON.parse(JSON.stringify(configJsonSchema())),
        "schemas/config.json is stale, run `deno task schemas`",
    );
});
