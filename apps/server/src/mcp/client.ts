import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { logger } from "../logger.js";
import { getConfig } from "../config.js";
import { TOOLS, executeTool, type ToolDefinition, type ToolContext } from "../tools/index.js";
import { createVoiceMcpServer } from "./server.js";

interface ConnectedMcpEntry {
  name: string;
  client: Client;
  server?: McpServer;
}

const MCP_CONNECT_TIMEOUT_MS = 5_000;

let connections: ConnectedMcpEntry[] = [];
let toolOwner = new Map<string, Client>();
let cachedTools: ToolDefinition[] | null = null;
let initPromise: Promise<void> | null = null;

function mapMcpToolToDefinition(tool: {
  name: string;
  description?: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, object>;
    required?: string[];
  };
}): ToolDefinition {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description ?? `Execute ${tool.name} via MCP`,
      parameters: {
        type: "object",
        properties: (tool.inputSchema?.properties ?? {}) as Record<string, unknown>,
        required: tool.inputSchema?.required ?? [],
      },
    },
  };
}

function extractTextContent(result: unknown): string {
  if (result && typeof result === "object" && "content" in result) {
    const content = (result as { content?: Array<{ type?: string; text?: string }> }).content;
    if (Array.isArray(content)) {
      const text = content
        .filter((item) => item?.type === "text" && typeof item.text === "string")
        .map((item) => item.text)
        .join("\n")
        .trim();
      if (text) return text;
    }
  }
  return "Tool executed via MCP.";
}

async function refreshToolCatalog(): Promise<ToolDefinition[]> {
  const nextOwner = new Map<string, Client>();
  const discovered: ToolDefinition[] = [];

  for (const entry of connections) {
    try {
      const { tools } = await entry.client.listTools();
      for (const tool of tools) {
        if (nextOwner.has(tool.name)) continue;
        nextOwner.set(tool.name, entry.client);
        discovered.push(mapMcpToolToDefinition(tool));
      }
    } catch (err) {
      logger.warn(
        { mcpServer: entry.name, err: err instanceof Error ? err.message : "unknown" },
        "Failed to list tools from MCP server"
      );
    }
  }

  toolOwner = nextOwner;
  cachedTools = discovered.length > 0 ? discovered : TOOLS;
  return cachedTools;
}

function parseExternalMcpUrls(override?: string[]): string[] {
  if (override) return override.map((u) => u.trim()).filter(Boolean);
  // Explicitly optional config: unset MCP_SERVER_URLS means no external
  // servers. The validated config value is used as-is (no invented URLs).
  return getConfig().mcpServerUrls;
}

/**
 * Initialize MCP Client connections:
 *  1. Built-in voice tools server over zero-latency InMemoryTransport
 *  2. Optional external MCP servers configured via MCP_SERVER_URLS
 */
export async function initMcpTools(externalUrls?: string[]): Promise<void> {
  if (connections.length > 0) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const localServer = createVoiceMcpServer();
    const localClient = new Client({
      name: "voice-assistant-agent",
      version: "1.0.0",
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([
      localServer.connect(serverTransport),
      localClient.connect(clientTransport),
    ]);

    connections.push({ name: "local-voice-tools", client: localClient, server: localServer });

    for (const urlStr of parseExternalMcpUrls(externalUrls)) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), MCP_CONNECT_TIMEOUT_MS);
      try {
        const transport = new StreamableHTTPClientTransport(new URL(urlStr));
        const client = new Client({
          name: "voice-assistant-agent",
          version: "1.0.0",
        });
        await client.connect(transport, { signal: controller.signal });
        connections.push({ name: urlStr, client });
        logger.info({ mcpServer: urlStr }, "Connected to external MCP server");
      } catch (err) {
        logger.warn(
          { mcpServer: urlStr, err: err instanceof Error ? err.message : "unknown" },
          "External MCP server unreachable; skipping"
        );
      } finally {
        clearTimeout(timeout);
      }
    }

    const catalog = await refreshToolCatalog();
    logger.info(
      { mcpServers: connections.length, toolCount: catalog.length },
      "MCP tool registry initialized"
    );
  })().catch((err) => {
    initPromise = null;
    throw err;
  });

  return initPromise;
}

/**
 * Return dynamically discovered OpenAI-compatible tool definitions from
 * all connected MCP servers.
 */
export async function getMcpTools(): Promise<ToolDefinition[]> {
  await initMcpTools();
  if (cachedTools) return cachedTools;
  return refreshToolCatalog();
}

/**
 * Execute a tool call via the MCP client that owns it, falling back to
 * direct execution if MCP has not registered a matching tool.
 */
export async function callMcpTool(
  name: string,
  args: Record<string, unknown>,
  options?: { signal?: AbortSignal; context?: ToolContext }
): Promise<string> {
  await initMcpTools();
  const client = toolOwner.get(name);
  // Local tools need user context (reminders); execute directly when context is provided.
  if (!client || options?.context?.userId) {
    return executeTool(name, args, options?.context);
  }

  const result = await client.callTool(
    { name, arguments: args },
    undefined,
    options?.signal ? { signal: options.signal } : undefined
  );

  if (result && typeof result === "object" && "isError" in result && result.isError) {
    logger.warn({ tool: name }, "MCP tool returned error result");
  }

  return extractTextContent(result);
}

/** Close all MCP client/server transports cleanly on shutdown or test teardown. */
export async function closeMcpClients(): Promise<void> {
  const toClose = connections;
  connections = [];
  toolOwner = new Map();
  cachedTools = null;
  initPromise = null;

  await Promise.allSettled(
    toClose.flatMap((entry) => [entry.client.close(), entry.server?.close()])
  );
}
