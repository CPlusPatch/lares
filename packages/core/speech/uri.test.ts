import { assertEquals, assertThrows } from "@std/assert";
import { parseServiceUri } from "./uri.ts";

Deno.test("a tcp URI gives its host and port", () => {
    assertEquals(parseServiceUri("tcp://127.0.0.1:10300"), {
        transport: "tcp",
        hostname: "127.0.0.1",
        port: 10300,
    });
    assertEquals(parseServiceUri("tcp://speech.local:1/"), {
        transport: "tcp",
        hostname: "speech.local",
        port: 1,
    });
});

Deno.test("an IPv6 host loses its brackets", () => {
    assertEquals(parseServiceUri("tcp://[::1]:10200"), {
        transport: "tcp",
        hostname: "::1",
        port: 10200,
    });
});

Deno.test("a unix URI gives its absolute path as written", () => {
    assertEquals(parseServiceUri("unix:///run/lares/tts.sock"), {
        transport: "unix",
        path: "/run/lares/tts.sock",
    });
    assertEquals(parseServiceUri("unix:///tmp/a b%20c.sock"), {
        transport: "unix",
        path: "/tmp/a b%20c.sock",
    });
});

Deno.test("a URI that isn't a tcp or unix address throws an error naming it", () => {
    for (
        const uri of [
            "",
            "http://localhost:80",
            "localhost:10300",
            "tcp://localhost",
            "tcp://[::1]",
            "tcp://:10300",
            "tcp://host:0",
            "tcp://host:65536",
            "tcp://host:port",
            "tcp://user@host:80",
            "tcp://host:80/path",
            "tcp://host:80?x=1",
            "unix://",
            "unix:///",
            "unix://relative.sock",
            "unix://host/tmp/x.sock",
        ]
    ) {
        assertThrows(() => parseServiceUri(uri), Error, "Invalid service URI");
    }
});
