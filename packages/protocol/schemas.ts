import { endpointJsonSchema } from "./json_schema.ts";

const dir = new URL("./schemas/", import.meta.url);

await Deno.mkdir(dir, { recursive: true });
await Deno.writeTextFile(
    new URL("endpoint_v1.json", dir),
    JSON.stringify(endpointJsonSchema(), null, 4) + "\n",
);
