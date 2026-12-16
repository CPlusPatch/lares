import { configJsonSchema } from "./schema.ts";

const dir = new URL("../schemas/", import.meta.url);

await Deno.mkdir(dir, { recursive: true });
await Deno.writeTextFile(
    new URL("config.json", dir),
    JSON.stringify(configJsonSchema(), null, 4) + "\n",
);
