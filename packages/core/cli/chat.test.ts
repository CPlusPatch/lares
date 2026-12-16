import { assertEquals, assertStringIncludes } from "@std/assert";
import type { CoreMessage } from "@lares/protocol";
import { afterInputEnd, afterSend, type ChatState, initialChatState, render } from "./chat.ts";

const delta = (text: string): CoreMessage => ({ type: "reply_delta", turn_id: "t1", text });
const turnState = (state: "thinking" | "done" | "cancelled" | "failed"): CoreMessage => ({
    type: "turn_state",
    turn_id: "t1",
    state,
});

Deno.test("a reply prints without newlines and a final state ends the line", () => {
    let state: ChatState = afterSend(initialChatState);
    let output = "";

    for (const message of [turnState("thinking"), delta("Hel"), delta("lo"), turnState("done")]) {
        const rendered = render(state, message);

        state = rendered.state;
        output += rendered.output;
    }

    assertEquals(output, "Hello\n");
    assertEquals(state, initialChatState);
});

Deno.test("a turn is running from the first non-final state until a final one", () => {
    const running = render(initialChatState, turnState("thinking")).state;

    assertEquals(running.turnRunning, true);

    for (const final of ["done", "cancelled", "failed"] as const) {
        assertEquals(render(running, turnState(final)).state.turnRunning, false);
    }
});

Deno.test("done with no reply text prints nothing", () => {
    assertEquals(render(afterSend(initialChatState), turnState("done")).output, "");
});

Deno.test("cancelled prints a note on its own line", () => {
    const midReply = render(afterSend(initialChatState), delta("Hel")).state;
    const { output } = render(midReply, turnState("cancelled"));

    assertEquals(output.startsWith("\n"), true);
    assertStringIncludes(output, "(cancelled)");
    assertEquals(output.endsWith("\n"), true);
});

Deno.test("a confirmation request prints the question and keeps the turn running", () => {
    const rendered = render(initialChatState, {
        type: "confirmation_request",
        turn_id: "t1",
        confirmation_id: "c1",
        question: "Turn off the lights?",
        expires_at: "2030-01-01T00:00:00Z",
    });

    assertEquals(rendered.output, "Turn off the lights? (yes/no)\n");
    assertEquals(rendered.state.turnRunning, true);
});

Deno.test("an error starts on its own line", () => {
    const midReply = render(afterSend(initialChatState), delta("Hel")).state;
    const rendered = render(midReply, { type: "error", code: "internal", message: "Broke." });

    assertEquals(rendered.output, "\nError: Broke.\n");
    assertEquals(rendered.state.midLine, false);
});

const confirmation: CoreMessage = {
    type: "confirmation_request",
    turn_id: "t1",
    confirmation_id: "c1",
    question: "Turn off the lights?",
    expires_at: "2030-01-01T00:00:00Z",
};

Deno.test("an error without a turn means no turn is running", () => {
    const running = afterSend(initialChatState);

    assertEquals(
        render(running, { type: "error", code: "internal", message: "x" })
            .state.turnRunning,
        false,
    );
    assertEquals(
        render(running, { type: "error", code: "internal", message: "x", turn_id: "t1" })
            .state.turnRunning,
        true,
    );
});

Deno.test("input ending with no turn running leaves at once", () => {
    assertEquals(afterInputEnd(initialChatState).leave, true);
});

Deno.test("input ending during a turn waits for a final state", () => {
    const ended = afterInputEnd(afterSend(initialChatState));

    assertEquals(ended.leave, false);
    assertEquals(render(ended.state, delta("Hi")).leave, false);
    assertEquals(render(ended.state, turnState("thinking")).leave, false);

    for (const final of ["done", "cancelled", "failed"] as const) {
        assertEquals(render(ended.state, turnState(final)).leave, true);
    }
});

Deno.test("a confirmation request after input ended prints a note and leaves", () => {
    const ended = afterInputEnd(afterSend(initialChatState));
    const rendered = render(ended.state, confirmation);

    assertStringIncludes(rendered.output, "No input left to answer with.");
    assertEquals(rendered.leave, true);
});

Deno.test("input ending with a confirmation pending prints a note and leaves", () => {
    const pending = render(afterSend(initialChatState), confirmation).state;
    const ended = afterInputEnd(pending);

    assertStringIncludes(ended.output, "No input left to answer with.");
    assertEquals(ended.leave, true);
});

Deno.test("nothing leaves while input is still open", () => {
    assertEquals(render(afterSend(initialChatState), turnState("done")).leave, false);
});
