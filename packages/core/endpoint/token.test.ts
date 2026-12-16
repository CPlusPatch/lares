import { assertEquals, assertMatch, assertNotEquals } from "@std/assert";
import { findDevice, hashToken, newToken } from "./token.ts";

Deno.test("hashToken returns the SHA-256 hex digest", async () => {
    assertEquals(
        await hashToken("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
});

Deno.test("newToken is prefixed, base64url and different each time", () => {
    const token = newToken();

    assertMatch(token, /^lrs_[A-Za-z0-9_-]{43}$/);
    assertNotEquals(token, newToken());
});

Deno.test("findDevice names the device whose hash matches the token", async () => {
    const devices = {
        kitchen: { token_sha256: await hashToken("one") },
        desk: { token_sha256: await hashToken("two") },
    };

    assertEquals(await findDevice(devices, "two"), "desk");
    assertEquals(await findDevice(devices, "one"), "kitchen");
});

Deno.test("findDevice finds nothing for an unknown token or no devices", async () => {
    const devices = { kitchen: { token_sha256: await hashToken("one") } };

    assertEquals(await findDevice(devices, "other"), undefined);
    assertEquals(await findDevice({}, "one"), undefined);
});
