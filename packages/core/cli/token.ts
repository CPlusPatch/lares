import { Command } from "@cliffy/command";
import { hashToken, newToken } from "../endpoint/token.ts";
import { print } from "./output.ts";

/** The text `lares token` prints: the token, its hash and the config snippet for the hash. */
export const tokenText = (device: string, token: string, hash: string): string => {
    const key = /^[A-Za-z0-9_-]+$/.test(device) ? device : JSON.stringify(device);

    return [
        `Token (give it to the device as LARES_TOKEN, it isn't stored): ${token}`,
        `SHA-256: ${hash}`,
        "",
        "Add this to your config file:",
        "",
        `[endpoint.devices.${key}]`,
        `token_sha256 = "${hash}"`,
        "",
    ].join("\n");
};

/** `lares token <device>`: makes a device token and prints it with its config snippet. */
export const tokenCommand = new Command()
    .description("Make a device token and print the config for it.")
    .arguments("<device:string>")
    .action(async (_options, device) => {
        const token = newToken();

        print(tokenText(device, token, await hashToken(token)));
    });
