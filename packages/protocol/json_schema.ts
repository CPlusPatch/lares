import { z } from "zod";
import {
    coreMessage,
    downstreamAudio,
    endpointMessage,
    protocolVersion,
    upstreamAudio,
} from "./endpoint.ts";

/** A JSON Schema document. */
export type JsonSchema = Record<string, unknown>;

const { $schema: _, ...endpointSchema } = z.toJSONSchema(endpointMessage) as JsonSchema;
const { $schema: __, ...coreSchema } = z.toJSONSchema(coreMessage) as JsonSchema;

const pcm = ({ width, channels }: { width: number; channels: number }): string =>
    `${channels === 1 ? "mono" : `${channels}-channel`} s${width * 8}le PCM`;

const description = [
    "Binary WebSocket frames carry raw PCM with no header, which JSON Schema can't describe.",
    `Endpoint to core, from \`wake\` to \`utterance_end\`: ${upstreamAudio.rate / 1000} kHz`,
    `${pcm(upstreamAudio)}.`,
    `Core to endpoint, after \`audio_start\`: ${pcm(downstreamAudio)} at its \`rate\`.`,
    "One stream at a time per direction.",
    "A turn can have several audio streams one after another.",
    "A final `turn_state` also ends an open stream, without `audio_stop`.",
].join(" ");

/**
 * The JSON Schema (draft 2020-12) of endpoint protocol v1. Validate with
 * `#/$defs/endpoint_message` or `#/$defs/core_message`, by direction.
 */
export const endpointJsonSchema = (): JsonSchema => ({
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `https://lares.invalid/schemas/endpoint_v${protocolVersion}.json`,
    title: `Lares endpoint protocol v${protocolVersion}`,
    description,
    $defs: {
        endpoint_message: endpointSchema,
        core_message: coreSchema,
    },
});
