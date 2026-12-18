import { getLogger } from "@logtape/logtape";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport";
import type { CallToolResult, Tool as McpTool } from "@modelcontextprotocol/sdk/types";
import type { Tool } from "../tool.ts";
import { Client, loadStdio } from "./sdk.ts";
import { type McpCall, type McpServerConfig, mcpTools } from "./tools.ts";

const logger = getLogger(["lares", "tools", "mcp"]);

/** The MCP servers the core started. */
export type McpServers = {
    /** The tools of the servers that are connected now. */
    tools: () => readonly Tool[];
    /** Settles, and never rejects, once every server has connected or failed. */
    ready: Promise<void>;
    /** Closes every connection, and ends the servers that run as child processes. */
    close: () => Promise<void>;
};

/** The environment of a server's child process: the safe defaults plus the named variables that are set. */
export const stdioEnv = (
    names: readonly string[],
    env: Record<string, string | undefined>,
    defaults: Record<string, string>,
): Record<string, string> => {
    const passed: Record<string, string> = {};

    for (const name of names) {
        const value = env[name];
        if (value !== undefined) passed[name] = value;
    }

    return { ...defaults, ...passed };
};

const stdioTransport = async (
    server: McpServerConfig,
    env: Record<string, string | undefined>,
): Promise<Transport> => {
    const { getDefaultEnvironment, StdioClientTransport } = await loadStdio();
    const [command, ...args] = server.command;

    return new StdioClientTransport({
        command,
        args,
        env: stdioEnv(server.env, env, getDefaultEnvironment()),
    });
};

const listAll = async (client: Client): Promise<McpTool[]> => {
    const tools: McpTool[] = [];
    let cursor: string | undefined;

    do {
        const page = await client.listTools(cursor === undefined ? undefined : { cursor });
        tools.push(...page.tools);
        cursor = page.nextCursor;
    } while (cursor !== undefined);

    return tools;
};

/**
 * Starts the MCP servers of the config in the background, so a slow one doesn't hold up the core.
 * A server that fails to connect or list its tools is logged and has none. One that closes later
 * loses its tools and isn't restarted. `options.env` is where `env` names are read from, and
 * `options.transport` replaces the stdio transport.
 */
export const startMcpServers = (
    servers: Readonly<Record<string, McpServerConfig>>,
    options: {
        env?: Record<string, string | undefined>;
        transport?: (name: string, server: McpServerConfig) => Transport;
    } = {},
): McpServers => {
    const live = new Map<string, readonly Tool[]>();
    const starts: { client: Client; connected: Promise<void> }[] = [];
    let closing = false;

    const start = async (name: string, server: McpServerConfig, client: Client): Promise<void> => {
        try {
            const transport = options.transport?.(name, server) ??
                await stdioTransport(server, options.env ?? Deno.env.toObject());
            // `close` may have run while the stdio module was loading.
            if (closing) return;

            await client.connect(transport);

            const listed = await listAll(client);
            // `close` may have run while the server was starting.
            if (closing) return;

            const call: McpCall = async (tool, args, signal, timeout) =>
                await client.callTool({ name: tool, arguments: args }, undefined, {
                    signal,
                    timeout,
                }) as CallToolResult;
            const tools = mcpTools({ server: name, config: server, tools: listed, call });

            live.set(name, tools);
            logger.info("The MCP server {server} is ready with {count} tools", {
                server: name,
                count: tools.length,
            });
        } catch (error) {
            if (closing) return;

            logger.error("The MCP server {server} failed: {message}", {
                server: name,
                message: (error as Error).message,
            });
            await client.close().catch(() => {});
        }
    };

    for (const [name, server] of Object.entries(servers)) {
        const client = new Client({ name: "lares", version: "0.0.0" });

        client.onclose = () => {
            if (closing || !live.delete(name)) return;

            logger.warn("The MCP server {server} closed, so its tools are gone", { server: name });
        };
        starts.push({ client, connected: start(name, server, client) });
    }

    const ready = Promise.all(starts.map((s) => s.connected)).then(() => {});

    return {
        tools: () => [...live.values()].flat(),
        ready,
        close: async () => {
            closing = true;
            live.clear();

            const results = await Promise.allSettled(
                // Closing first ends a connect that is still waiting for the server to answer.
                starts.map(async ({ client, connected }) => {
                    await client.close();
                    await connected;
                    await client.close();
                }),
            );

            for (const result of results) {
                if (result.status === "rejected") {
                    logger.warn("Closing an MCP server failed: {message}", {
                        message: (result.reason as Error).message,
                    });
                }
            }
        },
    };
};
