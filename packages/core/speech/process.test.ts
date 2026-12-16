import { assertEquals, assertRejects } from "@std/assert";
import { startProcess } from "./process.ts";
import { fakeChild, fakeDeps, withLogs } from "./test_process.ts";

Deno.test("the command gets --uri for a socket in a private directory under the runtime dir", () => {
    const stt = fakeChild();
    const { deps, spawned, made } = fakeDeps([stt], "/run/user/1000");

    const process = startProcess({ name: "stt", command: ["uv", "run", "x", "stt"], deps });

    assertEquals(process.uri, "unix:///run/user/1000/lares-1/stt.sock");
    assertEquals(made, [{ dir: "/run/user/1000", prefix: "lares-" }]);
    assertEquals(spawned, [{
        command: "uv",
        args: ["run", "x", "stt", "--uri", "unix:///run/user/1000/lares-1/stt.sock"],
    }]);
});

Deno.test("without a runtime dir the default temp directory is used", () => {
    const { deps, made } = fakeDeps([fakeChild()]);

    startProcess({ name: "tts", command: ["tts"], deps });

    assertEquals(made, [{ dir: undefined, prefix: "lares-" }]);
});

Deno.test("output lines are logged at info, across chunks and without a final newline", async () => {
    await withLogs(async (records) => {
        const stt = fakeChild();
        const process = startProcess({ name: "stt", command: ["stt"], deps: fakeDeps([stt]).deps });

        stt.write("first li");
        stt.write("ne\nsecond\r\n\nthi");
        stt.write("rd\n");
        stt.write("last", "stderr");
        stt.exit(0);
        await process.exited;

        const lines = records.filter((record) => record.level === "info");

        assertEquals(lines.map((record) => record.properties.line).sort(), [
            "first line",
            "last",
            "second",
            "third",
        ]);
        assertEquals(lines[0].category, ["lares", "speech", "stt"]);
    });
});

Deno.test("an exit nobody asked for is logged with the code and the last output line", async () => {
    await withLogs(async (records) => {
        const tts = fakeChild();
        const process = startProcess({ name: "tts", command: ["tts"], deps: fakeDeps([tts]).deps });

        tts.write("loading\nTraceback: boom\n", "stderr");
        tts.exit(3);

        assertEquals(await process.exited, "exited with code 3, last output: Traceback: boom");

        const errors = records.filter((record) => record.level === "error");

        assertEquals(errors.map((record) => record.properties.outcome), [
            "exited with code 3, last output: Traceback: boom",
        ]);
        assertEquals(errors[0].category, ["lares", "speech", "tts"]);
    });
});

Deno.test("a process killed by a signal on its own is reported with the signal", async () => {
    const stt = fakeChild();
    const process = startProcess({ name: "stt", command: ["stt"], deps: fakeDeps([stt]).deps });

    stt.exit(137, "SIGKILL");

    assertEquals(await process.exited, "was stopped by SIGKILL");
});

Deno.test("stop sends SIGTERM, waits for the exit, removes the directory and logs no error", async () => {
    await withLogs(async (records) => {
        const stt = fakeChild(["SIGTERM"]);
        const { deps, removed } = fakeDeps([stt]);
        const process = startProcess({ name: "stt", command: ["stt"], deps });

        await process.stop();
        await process.stop();

        assertEquals(stt.signals, ["SIGTERM"]);
        assertEquals(removed, ["/tmp/lares-1"]);
        assertEquals(records.filter((record) => record.level === "error"), []);
    });
});

Deno.test("a process that ignores SIGTERM gets SIGKILL after the grace period", async () => {
    const stt = fakeChild(["SIGKILL"]);
    const process = startProcess({
        name: "stt",
        command: ["stt"],
        graceMs: 20,
        deps: fakeDeps([stt]).deps,
    });

    await process.stop();

    assertEquals(stt.signals, ["SIGTERM", "SIGKILL"]);
});

Deno.test("a killed process whose child keeps the output open doesn't block stop", async () => {
    const stt = fakeChild(["SIGKILL"]);
    const deps = {
        ...fakeDeps([]).deps,
        spawn: () => ({ ...stt.child, stdout: new ReadableStream<Uint8Array>() }),
    };
    const process = startProcess({ name: "stt", command: ["uv"], graceMs: 20, deps });

    await process.stop();

    assertEquals(await process.exited, "was stopped by SIGKILL");
});

Deno.test("stopping a process that already exited signals nothing and still cleans up", async () => {
    const stt = fakeChild();
    const { deps, removed } = fakeDeps([stt]);
    const process = startProcess({ name: "stt", command: ["stt"], deps });

    await withLogs(async () => {
        stt.exit(1);
        await process.exited;
        await process.stop();
    });

    assertEquals(stt.signals, []);
    assertEquals(removed, ["/tmp/lares-1"]);
});

Deno.test("a command that can't start throws an error naming it and removes the directory", async () => {
    const { deps, removed } = fakeDeps([]);

    await assertRejects(
        () => Promise.resolve().then(() => startProcess({ name: "stt", command: ["nope"], deps })),
        Error,
        "Can't start nope",
    );
    assertEquals(removed, ["/tmp/lares-1"]);
});
