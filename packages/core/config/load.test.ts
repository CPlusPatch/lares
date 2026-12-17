import { assertEquals, assertRejects } from "@std/assert";
import { defaultModels } from "../brain/brain.ts";
import { defaultPolicy } from "../tools/policy.ts";
import { loadConfig } from "./load.ts";

/** A fake `readTextFile` over `files`, recording every path it was asked for. */
const fakeFiles = (files: Partial<Record<string, string>>) => {
    const asked: string[] = [];
    const readTextFile = (path: string): Promise<string> => {
        asked.push(path);

        const text = files[path];
        if (text === undefined) return Promise.reject(new Deno.errors.NotFound());

        return Promise.resolve(text);
    };

    return { asked, readTextFile };
};

const home = { HOME: "/home/u" };

Deno.test("with no config file, the defaults apply", async () => {
    const { asked, readTextFile } = fakeFiles({});

    const config = await loadConfig({ env: home, readTextFile });

    assertEquals(asked, ["/home/u/.config/lares/config.toml"]);
    assertEquals(config.log, { level: "info" });
    assertEquals(config.brain, { default_tier: "fast", models: defaultModels });
    assertEquals(config.store, { path: "/home/u/.local/state/lares/lares.db" });
    assertEquals(config.policy, defaultPolicy);
});

Deno.test("the default config and store paths follow the XDG variables", async () => {
    const env = { HOME: "/home/u", XDG_CONFIG_HOME: "/xdg/config", XDG_STATE_HOME: "/xdg/state" };
    const { asked, readTextFile } = fakeFiles({});

    const config = await loadConfig({ env, readTextFile });

    assertEquals(asked, ["/xdg/config/lares/config.toml"]);
    assertEquals(config.store.path, "/xdg/state/lares/lares.db");
});

Deno.test("without XDG variables the default paths fall back to HOME", async () => {
    const { asked, readTextFile } = fakeFiles({});

    const config = await loadConfig({ env: home, readTextFile });

    assertEquals(asked, ["/home/u/.config/lares/config.toml"]);
    assertEquals(config.store.path, "/home/u/.local/state/lares/lares.db");
});

Deno.test("with neither HOME nor an XDG variable, loading throws", async () => {
    const { readTextFile } = fakeFiles({});

    await assertRejects(
        () => loadConfig({ env: {}, readTextFile }),
        Error,
        "XDG_CONFIG_HOME or HOME",
    );
});

Deno.test("LARES_CONFIG picks the config file", async () => {
    const env = { ...home, LARES_CONFIG: "/etc/lares.toml" };
    const { asked, readTextFile } = fakeFiles({
        "/etc/lares.toml": '[brain]\ndefault_tier = "deep"\n',
    });

    const config = await loadConfig({ env, readTextFile });

    assertEquals(asked, ["/etc/lares.toml"]);
    assertEquals(config.brain.default_tier, "deep");
});

Deno.test("options.path picks the config file over LARES_CONFIG", async () => {
    const env = { ...home, LARES_CONFIG: "/env.toml" };
    const { asked, readTextFile } = fakeFiles({
        "/env.toml": '[log]\nlevel = "warning"\n',
        "/opt/cli.toml": '[log]\nlevel = "debug"\n',
    });

    const config = await loadConfig({ env, path: "/opt/cli.toml", readTextFile });

    assertEquals(asked, ["/opt/cli.toml"]);
    assertEquals(config.log.level, "debug");
});

Deno.test("a missing explicit config file throws and names the path", async () => {
    const { readTextFile } = fakeFiles({});

    await assertRejects(
        () => loadConfig({ env: home, path: "/missing.toml", readTextFile }),
        Error,
        "/missing.toml",
    );
});

Deno.test("values in the config file override the defaults", async () => {
    const { readTextFile } = fakeFiles({
        "/home/u/.config/lares/config.toml": [
            "[brain]",
            'default_tier = "deep"',
            "[store]",
            'path = "/data/lares.db"',
            "",
        ].join("\n"),
    });

    const config = await loadConfig({ env: home, readTextFile });

    assertEquals(config.brain.default_tier, "deep");
    assertEquals(config.brain.models, defaultModels);
    assertEquals(config.store.path, "/data/lares.db");
});

Deno.test("LARES_* variables override the config file", async () => {
    const env = {
        ...home,
        LARES_CONFIG: "/etc/lares.toml",
        LARES_BRAIN__MODELS__FAST: "env-fast",
        LARES_CONFIRMATIONS__TIMEOUT_S: "10",
        LARES_CONVERSATION__IDLE_TIMEOUT_MIN: "30",
        LARES_HOME_ASSISTANT__FAST_PATH: "false",
    };
    const { readTextFile } = fakeFiles({
        "/etc/lares.toml": [
            "[brain.models]",
            'fast = "file-fast"',
            'deep = "file-deep"',
            "[conversation]",
            'scope = "house"',
            "[home_assistant]",
            "fast_path = true",
            "",
        ].join("\n"),
    });

    const config = await loadConfig({ env, readTextFile });

    assertEquals(config.home_assistant.fast_path, false);
    assertEquals(config.brain.models, { fast: "env-fast", deep: "file-deep" });
    assertEquals(config.confirmations.timeout_s, 10);
    assertEquals(config.conversation, { scope: "house", idle_timeout_min: 30 });
});

Deno.test("speech services come from the config file and the environment", async () => {
    const env = { ...home, LARES_SPEECH__STT__URI: "tcp://127.0.0.1:10300" };
    const { readTextFile } = fakeFiles({
        "/home/u/.config/lares/config.toml": [
            "[speech.tts]",
            'command = ["uv", "run", "lares-speech", "tts"]',
            "",
        ].join("\n"),
    });

    const config = await loadConfig({ env, readTextFile });

    assertEquals(config.speech, {
        stt: { uri: "tcp://127.0.0.1:10300" },
        tts: { command: ["uv", "run", "lares-speech", "tts"] },
    });
});

Deno.test("a speech URI from the environment next to a command in the file throws", async () => {
    const env = { ...home, LARES_SPEECH__STT__URI: "tcp://127.0.0.1:10300" };
    const { readTextFile } = fakeFiles({
        "/home/u/.config/lares/config.toml": '[speech.stt]\ncommand = ["x"]\n',
    });

    await assertRejects(() => loadConfig({ env, readTextFile }), Error, "not both");
});

Deno.test("a bad value throws and names its key", async () => {
    const { readTextFile } = fakeFiles({
        "/home/u/.config/lares/config.toml": '[brain]\ndefault_tier = "slow"\n',
    });

    await assertRejects(
        () => loadConfig({ env: home, readTextFile }),
        Error,
        "brain.default_tier",
    );
});

Deno.test("a TOML syntax error throws and names the file", async () => {
    const { readTextFile } = fakeFiles({ "/cfg.toml": "[brain\ndefault_tier = " });

    await assertRejects(
        () => loadConfig({ env: home, path: "/cfg.toml", readTextFile }),
        Error,
        "/cfg.toml",
    );
});

Deno.test("policy overrides merge into the default policy", async () => {
    const { readTextFile } = fakeFiles({
        "/home/u/.config/lares/config.toml": [
            "[policy.classes]",
            'read = "confirm"',
            "[policy.tools]",
            'calculator = "deny"',
            "",
        ].join("\n"),
    });

    const config = await loadConfig({ env: home, readTextFile });

    assertEquals(config.policy.classes, { ...defaultPolicy.classes, read: "confirm" });
    assertEquals(config.policy.tools, { ...defaultPolicy.tools, calculator: "deny" });
});

Deno.test("endpoint devices come from the config file and the port from the environment", async () => {
    const hash = "0".repeat(64);
    const env = { ...home, LARES_ENDPOINT__PORT: "8000" };
    const { readTextFile } = fakeFiles({
        "/home/u/.config/lares/config.toml": [
            "[endpoint.devices.kitchen]",
            `token_sha256 = "${hash}"`,
            "",
        ].join("\n"),
    });

    const config = await loadConfig({ env, readTextFile });

    assertEquals(config.endpoint, {
        host: "127.0.0.1",
        port: 8000,
        devices: { kitchen: { token_sha256: hash } },
    });
});

Deno.test("a bad token hash throws and names its path", async () => {
    const { readTextFile } = fakeFiles({
        "/home/u/.config/lares/config.toml": [
            "[endpoint.devices.kitchen]",
            'token_sha256 = "nope"',
            "",
        ].join("\n"),
    });

    await assertRejects(
        () => loadConfig({ env: home, readTextFile }),
        Error,
        "endpoint.devices.kitchen.token_sha256",
    );
});
