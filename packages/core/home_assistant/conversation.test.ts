import { assertEquals } from "@std/assert";
import { homeAssistantConversation } from "./conversation.ts";

const never = new AbortController().signal;

type Seen = { auth: string | null; type: string | null; path: string; body: unknown };

const speaking = (response_type: string, speech: string, data?: object) => ({
    response: { response_type, speech: { plain: { speech } }, ...(data && { data }) },
});

/** Runs `ask` against a fake Home Assistant that answers with `reply`, and returns what it saw. */
const against = async (
    reply: (request: Request) => Response | Promise<Response>,
    ask: (url: string) => Promise<string | undefined>,
) => {
    const seen: Seen[] = [];
    const server = Deno.serve(
        { hostname: "127.0.0.1", port: 0, onListen: () => {} },
        async (request) => {
            seen.push({
                auth: request.headers.get("Authorization"),
                type: request.headers.get("Content-Type"),
                path: new URL(request.url).pathname,
                body: await request.json(),
            });

            return reply(request);
        },
    );

    try {
        return { speech: await ask(`http://127.0.0.1:${server.addr.port}/`), seen };
    } finally {
        await server.shutdown();
    }
};

const askWith = (options: { timeoutMs?: number; signal?: AbortSignal } = {}) => (url: string) =>
    homeAssistantConversation({
        url,
        token: "secret",
        agentId: "conversation.home_assistant",
        timeoutMs: options.timeoutMs,
    })({ text: "turn off the kitchen light", language: "en", signal: options.signal ?? never });

Deno.test("an action Home Assistant did gives its speech", async () => {
    const { speech } = await against(
        () => Response.json(speaking("action_done", "Turned off the light.")),
        askWith(),
    );

    assertEquals(speech, "Turned off the light.");
});

Deno.test("an answer to a question gives its speech", async () => {
    const { speech } = await against(
        () => Response.json(speaking("query_answer", "It is 21 degrees.")),
        askWith(),
    );

    assertEquals(speech, "It is 21 degrees.");
});

Deno.test("an error response, with its speech, is passed on to the brain", async () => {
    const { speech } = await against(
        () =>
            Response.json(
                speaking("error", "Sorry, I couldn't understand that", { code: "no_intent_match" }),
            ),
        askWith(),
    );

    assertEquals(speech, undefined);
});

Deno.test("a handled response without speech is passed on", async () => {
    const replies = [
        speaking("action_done", ""),
        { response: { response_type: "action_done", speech: { plain: { speech: null } } } },
        { response: { response_type: "action_done", speech: null } },
        { response: { response_type: "action_done" } },
    ];

    for (const reply of replies) {
        const { speech } = await against(() => Response.json(reply), askWith());

        assertEquals(speech, undefined);
    }
});

Deno.test("an HTTP error and a body that isn't a response are passed on", async () => {
    const failed = await against(() => new Response("boom", { status: 500 }), askWith());
    const garbled = await against(() => new Response("not json"), askWith());
    const unexpected = await against(() => Response.json({ nope: true }), askWith());

    assertEquals([failed.speech, garbled.speech, unexpected.speech], [
        undefined,
        undefined,
        undefined,
    ]);
});

Deno.test("a slow Home Assistant is passed on once the timeout is over", async () => {
    const { speech } = await against(
        async () => {
            await new Promise((resolve) => setTimeout(resolve, 200));

            return Response.json(speaking("action_done", "Too late."));
        },
        askWith({ timeoutMs: 20 }),
    );

    assertEquals(speech, undefined);
});

Deno.test("an aborted signal gives undefined", async () => {
    const controller = new AbortController();

    controller.abort(new Error("cancelled"));

    const { speech } = await against(
        () => Response.json(speaking("action_done", "Done.")),
        askWith({ signal: controller.signal }),
    );

    assertEquals(speech, undefined);
});

Deno.test("the request carries the token, the text, the language and the agent", async () => {
    const { seen } = await against(
        () => Response.json(speaking("action_done", "Done.")),
        (url) =>
            homeAssistantConversation({ url, token: "secret", agentId: "conversation.custom" })({
                text: "éteins la lumière",
                language: "fr",
                signal: never,
            }),
    );

    assertEquals(seen, [{
        auth: "Bearer secret",
        type: "application/json",
        path: "/api/conversation/process",
        body: { text: "éteins la lumière", language: "fr", agent_id: "conversation.custom" },
    }]);
});
