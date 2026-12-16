import { assertEquals } from "@std/assert";
import { defaultPolicy, verdictFor } from "./policy.ts";

Deno.test("verdictFor uses the class verdict by default", () => {
    assertEquals(verdictFor(defaultPolicy, "time", "read"), "allow");
    assertEquals(verdictFor(defaultPolicy, "x", "local_write"), "confirm");
    assertEquals(verdictFor(defaultPolicy, "x", "external_write"), "confirm");
    assertEquals(verdictFor(defaultPolicy, "x", "egress"), "confirm");
    assertEquals(verdictFor(defaultPolicy, "x", "destructive"), "deny");
});

Deno.test("verdictFor lets a per-tool override beat the class", () => {
    assertEquals(verdictFor(defaultPolicy, "WebSearch", "egress"), "allow");
    assertEquals(verdictFor(defaultPolicy, "WebFetch", "egress"), "allow");
    assertEquals(
        verdictFor({ ...defaultPolicy, tools: { time: "deny" } }, "time", "read"),
        "deny",
    );
});

Deno.test("verdictFor denies destructive tools whatever the policy says", () => {
    const policy = {
        classes: { ...defaultPolicy.classes, destructive: "allow" },
        tools: { wipe: "allow" },
    } as const;

    assertEquals(verdictFor(policy, "wipe", "destructive"), "deny");
    assertEquals(verdictFor(policy, "other", "destructive"), "deny");
});
