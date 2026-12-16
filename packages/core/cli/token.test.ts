import { assertEquals, assertStringIncludes } from "@std/assert";
import { hashToken, newToken } from "../endpoint/token.ts";
import { tokenText } from "./token.ts";

Deno.test("tokenText prints the hash of the token and a config snippet", async () => {
    const token = newToken();
    const hash = await hashToken(token);
    const text = tokenText("laptop", token, hash);

    assertStringIncludes(text, token);
    assertStringIncludes(text, `[endpoint.devices.laptop]\ntoken_sha256 = "${hash}"`);
});

Deno.test("tokenText quotes a device name that isn't a bare TOML key", () => {
    const text = tokenText("my laptop", "t", "h");

    assertEquals(text.includes('[endpoint.devices."my laptop"]'), true);
});
