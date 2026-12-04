#!/usr/bin/env node
import "dotenv/config";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { captureStorefront } from "./capture.js";
import { evaluateStorefront } from "./critic.js";

const server = new McpServer({
  name: "storefront-critic",
  version: "0.1.0",
});

server.tool(
  "audit_storefront_url",
  "Captures desktop (1440x900) and mobile (390x844) screenshots plus DOM/network/overflow/broken-image/blank-render probes for a live storefront URL, then runs a stateless Vision LLM visual QA audit against a strict hostile e-commerce rubric. Returns a Zod-validated JSON report with overallScore, passedShipGate, hardFails, categoryScores, and actionable defectTickets for automated self-repair loops.",
  {
    url: z
      .string()
      .url()
      .describe("Live storefront URL to audit (http://, https://, or file://)."),
  },
  async ({ url }) => {
    try {
      const capture = await captureStorefront(url);
      const report = await evaluateStorefront(capture);

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(report, null, 2),
          },
        ],
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                error: message,
                url,
              },
              null,
              2,
            ),
          },
        ],
      };
    }
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[storefront-critic-mcp] MCP server running on stdio");
}

main().catch((err: unknown) => {
  console.error("[storefront-critic-mcp] Fatal error:", err);
  process.exit(1);
});
