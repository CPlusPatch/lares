import { configure, type LogRecord, reset } from "@logtape/logtape";
import type { ChildProcess, ProcessDeps } from "./process.ts";

/** A fake child process: write to its output, end it, and see the signals it was sent. */
export type FakeChild = {
    child: ChildProcess;
    /** Every signal sent to it. */
    signals: Deno.Signal[];
    write: (text: string, stream?: "stdout" | "stderr") => void;
    /** Ends it, as if it exited by itself. */
    exit: (code: number, signal?: Deno.Signal | null) => void;
};

/** Makes a fake child that exits with `signal` when it receives one of `diesOn`. */
export const fakeChild = (diesOn: Deno.Signal[] = ["SIGTERM", "SIGKILL"]): FakeChild => {
    const encoder = new TextEncoder();
    const controllers = {} as Record<
        "stdout" | "stderr",
        ReadableStreamDefaultController<Uint8Array>
    >;
    const stream = (name: "stdout" | "stderr") =>
        new ReadableStream<Uint8Array>({
            start: (controller) => void (controllers[name] = controller),
        });
    const stdout = stream("stdout");
    const stderr = stream("stderr");
    const signals: Deno.Signal[] = [];

    let ended = false;
    let finish: (status: Deno.CommandStatus) => void = () => {};
    const status = new Promise<Deno.CommandStatus>((resolve) => (finish = resolve));

    const exit = (code: number, signal: Deno.Signal | null = null): void => {
        ended = true;
        controllers.stdout.close();
        controllers.stderr.close();
        finish({ success: code === 0, code, signal });
    };

    return {
        child: {
            stdout,
            stderr,
            status,
            kill: (signo) => {
                if (ended) throw new TypeError("Child process has already terminated");

                signals.push(signo);
                if (diesOn.includes(signo)) exit(128, signo);
            },
        },
        signals,
        write: (text, name = "stdout") => controllers[name].enqueue(encoder.encode(text)),
        exit,
    };
};

/** Fake `ProcessDeps` and a record of what they were asked. */
export type FakeDeps = {
    deps: ProcessDeps;
    spawned: { command: string; args: string[] }[];
    made: { dir?: string; prefix: string }[];
    removed: string[];
};

/** Fake `ProcessDeps` that hand out `children` in order and record what they were asked. */
export const fakeDeps = (children: FakeChild[], runtimeDir?: string): FakeDeps => {
    const spawned: { command: string; args: string[] }[] = [];
    const made: { dir?: string; prefix: string }[] = [];
    const removed: string[] = [];
    const deps: ProcessDeps = {
        spawn: (command, args) => {
            spawned.push({ command, args });

            const next = children[spawned.length - 1];
            if (!next) throw new Deno.errors.NotFound(`Failed to spawn '${command}'`);

            return next.child;
        },
        makeTempDir: (options) => {
            made.push(options);

            return `${options.dir ?? "/tmp"}/${options.prefix}${made.length}`;
        },
        removeDir: (path) => void removed.push(path),
        runtimeDir: () => runtimeDir,
    };

    return { deps, spawned, made, removed };
};

/** Runs `run` with the logs of `lares` collected in `records`. */
export const withLogs = async (run: (records: LogRecord[]) => Promise<void>): Promise<void> => {
    const records: LogRecord[] = [];

    await configure({
        reset: true,
        sinks: { test: (record) => void records.push(record) },
        loggers: [
            { category: ["lares"], lowestLevel: "debug", sinks: ["test"] },
            { category: ["logtape", "meta"], lowestLevel: "warning", sinks: [] },
        ],
    });

    try {
        await run(records);
    } finally {
        await reset();
    }
};
