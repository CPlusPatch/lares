import { Command, ValidationError } from "@cliffy/command";
import { getLogger } from "@logtape/logtape";
import { type CoreMessage, coreMessage, protocolVersion } from "@lares/protocol";
import { setUpLogging } from "../log.ts";
import { dim, print } from "./output.ts";

/** What the chat needs to remember between messages. */
export type ChatState = {
    /** A turn has started and hasn't reached a final state. */
    readonly turnRunning: boolean;
    /** The last thing printed was reply text with no newline after it. */
    readonly midLine: boolean;
    /** A confirmation request is waiting for an answer. */
    readonly confirming: boolean;
    /** Stdin has ended, so nothing more will be sent. */
    readonly inputEnded: boolean;
};

/** What to print, the state after it, and whether the chat should exit. */
export type Rendered = { output: string; state: ChatState; leave: boolean };

/** The state before any turn. */
export const initialChatState: ChatState = {
    turnRunning: false,
    midLine: false,
    confirming: false,
    inputEnded: false,
};

const noInputNote = "No input left to answer with.\n";

/** The state after the user sends a line. */
export const afterSend = (state: ChatState): ChatState => ({
    ...state,
    turnRunning: true,
    confirming: false,
});

/** The state after stdin ends. The chat waits for a running turn unless it needs an answer. */
export const afterInputEnd = (state: ChatState): Rendered => ({
    output: state.confirming ? `${state.midLine ? "\n" : ""}${noInputNote}` : "",
    state: { ...state, inputEnded: true, midLine: false },
    leave: !state.turnRunning || state.confirming,
});

const renderMessage = (
    state: ChatState,
    message: CoreMessage,
): { output: string; state: ChatState } => {
    const lineBreak = state.midLine ? "\n" : "";

    switch (message.type) {
        case "reply_delta":
            return {
                output: message.text,
                state: { ...state, turnRunning: true, midLine: !message.text.endsWith("\n") },
            };

        case "turn_state": {
            if (message.state === "done" || message.state === "failed") {
                return {
                    output: lineBreak,
                    state: { ...state, turnRunning: false, confirming: false, midLine: false },
                };
            }

            if (message.state === "cancelled") {
                return {
                    output: `${lineBreak}${dim("(cancelled)")}\n`,
                    state: { ...state, turnRunning: false, confirming: false, midLine: false },
                };
            }

            return { output: "", state: { ...state, turnRunning: true } };
        }

        case "confirmation_request":
            return {
                output: `${lineBreak}${message.question} (yes/no)\n`,
                state: { ...state, turnRunning: true, confirming: true, midLine: false },
            };

        case "error":
            return {
                output: `${lineBreak}Error: ${message.message}\n`,
                // An error without a turn answered a message, so no turn is running.
                state: {
                    ...state,
                    turnRunning: message.turn_id === undefined ? false : state.turnRunning,
                    midLine: false,
                },
            };

        // A text endpoint has no mic or speaker, so it ignores voice and volume messages.
        case "welcome":
        case "transcript":
        case "audio_start":
        case "audio_stop":
        case "volume":
            return { output: "", state };
    }
};

/** What to print for `message`, the state after it, and whether to exit. */
export const render = (state: ChatState, message: CoreMessage): Rendered => {
    const rendered = renderMessage(state, message);

    if (!state.inputEnded) return { ...rendered, leave: false };

    if (message.type === "confirmation_request") {
        return { ...rendered, output: rendered.output + noInputNote, leave: true };
    }

    return {
        ...rendered,
        leave: message.type === "turn_state" && !rendered.state.turnRunning,
    };
};

const logger = getLogger(["lares", "chat"]);

const parseMessage = (data: unknown): CoreMessage | undefined => {
    let json: unknown;

    try {
        json = typeof data === "string" ? JSON.parse(data) : undefined;
    } catch {
        // Handled below with the other invalid frames.
    }

    const result = coreMessage.safeParse(json);
    if (!result.success) {
        logger.warning("Ignored an invalid message from the core: {error}", {
            error: result.error.message,
        });

        return undefined;
    }

    return result.data;
};

/** Calls `onLine` for each line of `input`. It returns at end of input. */
const readLines = async (
    input: ReadableStream<Uint8Array>,
    onLine: (line: string) => void,
): Promise<void> => {
    const reader = input.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";

    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += value;

        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        lines.forEach(onLine);
    }

    if (buffer) onLine(buffer);
};

/** Connects, chats until stdin ends or the connection drops, and returns the exit code. */
export const runChat = async (
    options: {
        url: string;
        device: string;
        token: string;
        input: ReadableStream<Uint8Array>;
        print: (text: string) => void;
    },
): Promise<number> => {
    const { print } = options;
    const socket = new WebSocket(options.url);
    const exit = Promise.withResolvers<number>();
    let state = initialChatState;
    let ready = false;
    let leaving: number | undefined;

    const send = (message: object): void => socket.send(JSON.stringify(message));

    // Exits once the close handshake finishes, so the core sees a clean close.
    const leave = (code: number): void => {
        if (leaving !== undefined) return;

        leaving = code;
        socket.close();
    };

    const onSignal = (): void => {
        if (leaving !== undefined) return;

        if (state.turnRunning && socket.readyState === WebSocket.OPEN) send({ type: "cancel" });
        else leave(0);
    };

    socket.addEventListener("open", () => {
        send({
            type: "hello",
            v: protocolVersion,
            token: options.token,
            device: options.device,
            capabilities: {
                text: true,
                mic: false,
                speaker: false,
                screen: true,
                wake_word: false,
                echo_cancellation: "none",
            },
        });
    });

    socket.addEventListener("message", (event) => {
        const message = parseMessage(event.data);
        if (!message) return;

        if (!ready) {
            if (message.type === "error") {
                print(render(state, message).output);
                leave(1);
            } else if (message.type === "welcome") {
                ready = true;
                readLines(options.input, (line) => {
                    if (!line.trim() || leaving !== undefined) return;

                    send({ type: "text", text: line });
                    state = afterSend(state);
                }).then(() => {
                    const ended = afterInputEnd(state);

                    state = ended.state;
                    if (ended.leave) leave(0);
                }, (error) => {
                    print(`Can't read input: ${(error as Error).message}\n`);
                    leave(1);
                });
            }

            return;
        }

        const rendered = render(state, message);

        state = rendered.state;
        print(rendered.output);
        if (rendered.leave && leaving === undefined) leave(0);
    });

    socket.addEventListener("close", (event) => {
        if (leaving !== undefined) return exit.resolve(leaving);

        const why = event.reason || `code ${event.code}`;

        print(`${state.midLine ? "\n" : ""}Connection to ${options.url} closed: ${why}\n`);
        exit.resolve(1);
    });

    Deno.addSignalListener("SIGINT", onSignal);

    try {
        return await exit.promise;
    } finally {
        Deno.removeSignalListener("SIGINT", onSignal);
    }
};

/** `lares chat`: a text chat with a core over the endpoint protocol. */
export const chatCommand = new Command()
    .description("Chat with a running core. Reads the device token from $LARES_TOKEN.")
    .option("--url <url:string>", "WebSocket URL of the core.", { default: "ws://127.0.0.1:7770" })
    .option("--device <name:string>", "Device name. Defaults to the hostname.")
    .action(async ({ url, device }) => {
        const token = Deno.env.get("LARES_TOKEN");
        if (!token) {
            throw new ValidationError(
                "Set LARES_TOKEN to the device token from `lares token <device>`.",
            );
        }

        await setUpLogging({ level: "warning" });

        Deno.exit(
            await runChat({
                url,
                device: device ?? Deno.hostname(),
                token,
                input: Deno.stdin.readable,
                print,
            }),
        );
    });
