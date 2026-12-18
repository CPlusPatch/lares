import { z } from "zod";
import { getLogger } from "@logtape/logtape";
import type { CallToolResult, Tool as McpTool } from "@modelcontextprotocol/sdk/types";
import { type EffectClass, effectClass } from "@lares/protocol";
import type { ParsedConfig } from "../../config/schema.ts";
import type { Tool } from "../tool.ts";

const logger = getLogger(["lares", "tools", "mcp"]);

/** The config of one `[tools.servers.<name>]` section. */
export type McpServerConfig = ParsedConfig["tools"]["servers"][string];

/** Calls a tool of the server by its own name, and gives up after `timeoutMs` or on `signal`. */
export type McpCall = (
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    timeoutMs: number,
) => Promise<CallToolResult>;

const effectClassKey = "lares/effect_class";

const toolName = (server: string, name: string): string =>
    `${server}_${name.toLowerCase().replace(/[^a-z0-9_]/g, "_")}`;

const effectClassOf = (
    server: string,
    tool: McpTool,
    config: McpServerConfig,
): EffectClass => {
    const configured = config.tools[tool.name]?.effect_class;
    if (configured !== undefined) return configured;

    const declared = tool._meta?.[effectClassKey];
    if (declared !== undefined) {
        const parsed = effectClass.safeParse(declared);
        if (parsed.success) return parsed.data;

        logger.warn("Tool {tool} of {server} declares an invalid effect class: {declared}", {
            tool: tool.name,
            server,
            declared,
        });
    }

    if (config.effect_class !== undefined) return config.effect_class;

    return tool.annotations?.readOnlyHint === true ? "read" : "external_write";
};

// Other content has no use for the brain, so only its kind is kept.
const resultText = (result: CallToolResult): string => {
    const parts = result.content.map((part) =>
        part.type === "text" ? part.text : `[${part.type} omitted]`
    );
    if (parts.length === 0 && result.structuredContent !== undefined) {
        return JSON.stringify(result.structuredContent);
    }

    return parts.join("\n");
};

const inputSchema = (server: string, tool: McpTool): z.ZodObject | undefined => {
    try {
        // The SDK types nested schemas as `object`; `fromJSONSchema` throws on invalid ones.
        const schema = z.fromJSONSchema(tool.inputSchema as z.core.JSONSchema.JSONSchema);
        if (schema instanceof z.ZodObject) return schema;

        logger.warn("Skipped tool {tool} of {server}: its input isn't an object", {
            tool: tool.name,
            server,
        });
    } catch (error) {
        logger.warn("Skipped tool {tool} of {server}: its input schema can't be used: {message}", {
            tool: tool.name,
            server,
            message: (error as Error).message,
        });
    }
};

/**
 * Turns the tools an MCP server lists into gateway tools named `<server>_<tool>`, so a policy
 * names them that way. A tool whose name is taken or whose input isn't an object schema is skipped
 * with a warning.
 */
export const mcpTools = (
    options: {
        server: string;
        config: McpServerConfig;
        tools: readonly McpTool[];
        call: McpCall;
    },
): Tool[] => {
    const { server, config, call } = options;
    const result: Tool[] = [];
    const names = new Set<string>();

    for (const mcpTool of options.tools) {
        const name = toolName(server, mcpTool.name);
        if (names.has(name)) {
            logger.warn("Skipped tool {tool} of {server}: the name {name} is taken", {
                tool: mcpTool.name,
                server,
                name,
            });
            continue;
        }

        const input = inputSchema(server, mcpTool);
        if (!input) continue;

        const timeoutMs = (config.tools[mcpTool.name]?.timeout_s ?? config.timeout_s) * 1000;

        names.add(name);
        result.push({
            name,
            description: mcpTool.description || mcpTool.title || mcpTool.name,
            effect_class: effectClassOf(server, mcpTool, config),
            timeout_ms: timeoutMs,
            input,
            run: async (args, context) => {
                const called = await call(mcpTool.name, args, context.signal, timeoutMs);
                const text = resultText(called);
                if (called.isError) throw new Error(text || `${mcpTool.name} failed`);

                return text;
            },
        });
    }

    return result;
};
