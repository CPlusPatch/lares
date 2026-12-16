import { getLogger } from "@logtape/logtape";

/** The parts of a child process the core uses. A `Deno.ChildProcess` fits. */
export type ChildProcess = {
    readonly stdout: ReadableStream<Uint8Array>;
    readonly stderr: ReadableStream<Uint8Array>;
    readonly status: Promise<{ readonly code: number; readonly signal: Deno.Signal | null }>;
    readonly kill: (signo: Deno.Signal) => void;
};

/** What `startProcess` needs from the system, so a test can replace it. */
export type ProcessDeps = {
    /** Starts `command` with piped output and no input. Throws if it can't. */
    spawn: (command: string, args: string[]) => ChildProcess;
    /** Makes a private directory (mode 0700) under `dir`, or under the default temp directory. */
    makeTempDir: (options: { dir?: string; prefix: string }) => string;
    removeDir: (path: string) => void;
    /** The directory for runtime files, `$XDG_RUNTIME_DIR` if set. */
    runtimeDir: () => string | undefined;
};

const realDeps: ProcessDeps = {
    spawn: (command, args) =>
        new Deno.Command(command, { args, stdin: "null", stdout: "piped", stderr: "piped" })
            .spawn(),
    makeTempDir: (options) => Deno.makeTempDirSync(options),
    removeDir: (path) => {
        try {
            Deno.removeSync(path, { recursive: true });
        } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
    },
    runtimeDir: () => Deno.env.get("XDG_RUNTIME_DIR"),
};

/** A running speech service process. */
export type SpeechProcess = {
    /** The `unix://` URI the service was told to listen on. */
    readonly uri: string;
    /** Resolves when the process has exited and its output is read, with how it ended. */
    readonly exited: Promise<string>;
    /** SIGTERM, then SIGKILL after the grace period, then waits for the exit. Removes the socket directory. */
    readonly stop: () => Promise<void>;
};

const graceMs = 5000;

// Splits a byte stream into lines, including a last one without a newline.
const lines = async function* (stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
    const decoder = new TextDecoder();
    let rest = "";

    for await (const chunk of stream) {
        const parts = (rest + decoder.decode(chunk, { stream: true })).split("\n");

        rest = parts.pop() ?? "";
        for (const part of parts) yield part.replace(/\r$/, "");
    }

    rest += decoder.decode();
    if (rest !== "") yield rest;
};

/** Starts `command` with `--uri` set to a socket in a new private directory, and logs its output. */
export const startProcess = (options: {
    name: string;
    command: readonly string[];
    graceMs?: number;
    deps?: Partial<ProcessDeps>;
}): SpeechProcess => {
    const { name } = options;
    const deps = { ...realDeps, ...options.deps };
    const logger = getLogger(["lares", "speech", name]);
    const [program, ...args] = options.command;

    const dir = deps.makeTempDir({ dir: deps.runtimeDir() || undefined, prefix: "lares-" });
    const uri = `unix://${dir}/${name}.sock`;

    let child: ChildProcess;
    try {
        child = deps.spawn(program, [...args, "--uri", uri]);
    } catch (error) {
        deps.removeDir(dir);

        throw new Error(`Can't start ${program}: ${(error as Error).message}`, { cause: error });
    }

    let lastLine = "";
    let stopRequested = false;
    const killed = new AbortController();

    const forward = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
        try {
            const output = stream.pipeThrough(new TransformStream(), { signal: killed.signal });

            for await (const line of lines(output)) {
                if (line === "") continue;

                lastLine = line;
                logger.info("{line}", { line });
            }
        } catch (error) {
            if (killed.signal.aborted) return;

            logger.warning("Reading the output of the {name} service failed: {error}", {
                name,
                error,
            });
        }
    };

    const exited = (async () => {
        const [status] = await Promise.all([
            child.status,
            forward(child.stdout),
            forward(child.stderr),
        ]);

        const how = status.signal
            ? `was stopped by ${status.signal}`
            : `exited with code ${status.code}`;
        const outcome = lastLine ? `${how}, last output: ${lastLine}` : how;

        if (!stopRequested) logger.error("The {name} service {outcome}", { name, outcome });

        return outcome;
    })();

    const signal = (signo: Deno.Signal): void => {
        try {
            child.kill(signo);
        } catch (error) {
            // Deno throws a TypeError for a process that has already exited.
            if (!(error instanceof TypeError)) throw error;
        }
    };

    const kill = (): void => {
        logger.warning("The {name} service didn't stop in time, killing it", { name });
        signal("SIGKILL");
        // A wrapper such as `uv run` can leave a child that keeps the output open, so stop reading it.
        killed.abort();
    };

    let stopping: Promise<void> | undefined;

    const stop = (): Promise<void> =>
        stopping ??= (async () => {
            stopRequested = true;
            signal("SIGTERM");

            const timer = setTimeout(kill, options.graceMs ?? graceMs);

            try {
                await exited;
            } finally {
                clearTimeout(timer);
                deps.removeDir(dir);
            }
        })();

    return { uri, exited, stop };
};
