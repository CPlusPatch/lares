/**
 * The MCP SDK's classes, typed. Its `exports` map sends `*.js` types to `*.js.d.ts`, which doesn't
 * exist, so Deno types the `.js` imports as `any`; the paths without `.js` resolve types only.
 * @module
 */
import { Client as UntypedClient } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport as UntypedInMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer as UntypedMcpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Client as TypedClient } from "@modelcontextprotocol/sdk/client/index";
import type { InMemoryTransport as TypedInMemoryTransport } from "@modelcontextprotocol/sdk/inMemory";
import type { McpServer as TypedMcpServer } from "@modelcontextprotocol/sdk/server/mcp";

/** An MCP client. */
export const Client = UntypedClient as typeof TypedClient;
export type Client = TypedClient;

/** A pair of linked in-memory transports, for tests. */
export const InMemoryTransport = UntypedInMemoryTransport as typeof TypedInMemoryTransport;
export type InMemoryTransport = TypedInMemoryTransport;

/** An MCP server, for tests. */
export const McpServer = UntypedMcpServer as typeof TypedMcpServer;
export type McpServer = TypedMcpServer;

/** The stdio client module, loaded on use since loading it reads the environment. */
export const loadStdio = async (): Promise<
    typeof import("@modelcontextprotocol/sdk/client/stdio")
> => await import("@modelcontextprotocol/sdk/client/stdio.js");
