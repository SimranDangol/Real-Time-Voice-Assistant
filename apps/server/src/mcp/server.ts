import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { executeTool } from "../tools/index.js";

/**
 * Create an MCP Server exposing the Voice Assistant's tools over the
 * Model Context Protocol (used both in-process via InMemoryTransport and
 * externally via Streamable HTTP at POST /mcp).
 */
export function createVoiceMcpServer(): McpServer {
  const server = new McpServer({
    name: "real-time-voice-assistant",
    version: "1.0.0",
  });

  server.registerTool(
    "get_weather",
    {
      description: "Get the current weather and temperature for a given city or location.",
      inputSchema: {
        location: z
          .string()
          .describe("The city or location name, e.g. Pokhara, Kathmandu, Tokyo, New York"),
      },
    },
    async ({ location }) => ({
      content: [{ type: "text", text: await executeTool("get_weather", { location }) }],
    })
  );

  server.registerTool(
    "get_current_time",
    {
      description: "Get the current local time and date for a city or timezone.",
      inputSchema: {
        location: z
          .string()
          .optional()
          .describe("City or region to check the time for (e.g. Pokhara, Tokyo, London, UTC)"),
      },
    },
    async ({ location }) => ({
      content: [{ type: "text", text: await executeTool("get_current_time", { location }) }],
    })
  );

  server.registerTool(
    "set_reminder",
    {
      description: "Save a persistent reminder for the user with a task description and optional time.",
      inputSchema: {
        task: z.string().describe("The reminder message or task to remember"),
        time: z
          .string()
          .optional()
          .describe("When the reminder is due (e.g. 5:00 PM, tomorrow morning)"),
      },
    },
    async ({ task, time }) => ({
      content: [{ type: "text", text: await executeTool("set_reminder", { task, time }) }],
    })
  );

  server.registerTool(
    "list_reminders",
    {
      description: "List the user's active saved reminders.",
      inputSchema: {},
    },
    async () => ({
      content: [{ type: "text", text: await executeTool("list_reminders", {}) }],
    })
  );

  return server;
}
