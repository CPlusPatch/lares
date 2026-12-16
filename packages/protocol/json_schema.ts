import { z } from "zod";
import { coreMessage, endpointMessage, protocolVersion } from "./endpoint.ts";

/** A JSON Schema document. */
export type JsonSchema = Record<string, unknown>;

const { $schema: _, ...endpointSchema } = z.toJSONSchema(endpointMessage) as JsonSchema;
const { $schema: __, ...coreSchema } = z.toJSONSchema(coreMessage) as JsonSchema;

/**
 * The JSON Schema (draft 2020-12) of endpoint protocol v1. Validate with
 * `#/$defs/endpoint_message` or `#/$defs/core_message`, by direction.
 */
export const endpointJsonSchema = (): JsonSchema => ({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `https://lares.invalid/schemas/endpoint_v${protocolVersion}.json`,
    title: `Lares endpoint protocol v${protocolVersion}`,
    $defs: {
        endpoint_message: endpointSchema,
        core_message: coreSchema,
    },
});
