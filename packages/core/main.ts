/**
 * The `lares` command line: `serve` runs the core, `chat` talks to it, `token` makes device tokens,
 * and `transcribe` and `say` try the speech services.
 * @module
 */

import { Command } from "@cliffy/command";
import { chatCommand } from "./cli/chat.ts";
import { sayCommand } from "./cli/say.ts";
import { serveCommand } from "./cli/serve.ts";
import { tokenCommand } from "./cli/token.ts";
import { transcribeCommand } from "./cli/transcribe.ts";

await new Command()
    .name("lares")
    .description("The Lares core and its tools.")
    .command("serve", serveCommand)
    .command("chat", chatCommand)
    .command("token", tokenCommand)
    .command("transcribe", transcribeCommand)
    .command("say", sayCommand)
    .parse(Deno.args);
