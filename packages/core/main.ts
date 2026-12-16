/**
 * The `lares` command line: `serve` runs the core, `chat` talks to it, `token` makes device tokens.
 * @module
 */

import { Command } from "@cliffy/command";
import { chatCommand } from "./cli/chat.ts";
import { serveCommand } from "./cli/serve.ts";
import { tokenCommand } from "./cli/token.ts";

await new Command()
    .name("lares")
    .description("The Lares core and its tools.")
    .command("serve", serveCommand)
    .command("chat", chatCommand)
    .command("token", tokenCommand)
    .parse(Deno.args);
