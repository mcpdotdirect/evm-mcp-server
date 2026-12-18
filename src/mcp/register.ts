import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { toolErrorData } from "../core/errors.js";
import type { ToolDefinition } from "../core/tool.js";

/**
 * Registers a core tool. Its summary becomes the text content, and its data, `meta` and
 * `truncated` become structuredContent. A thrown error becomes an error result whose
 * structuredContent carries `error: {code, message, next, retriable}`. Register on the view
 * withRedaction returns, so both pass through redaction.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function registerCoreTool(server: McpServer, tool: ToolDefinition<any, any>): void {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.input,
      annotations: {
        title: tool.title,
        readOnlyHint: tool.hints.readOnly,
        destructiveHint: tool.hints.destructive,
        idempotentHint: tool.hints.idempotent,
        openWorldHint: tool.hints.openWorld,
      },
    },
    async (input: unknown): Promise<CallToolResult> => {
      try {
        const result = await tool.run(input);
        return {
          content: [{ type: "text", text: result.summary }],
          structuredContent: { ...result.data, meta: result.meta, ...(result.truncated ? { truncated: true } : {}) },
        };
      } catch (error) {
        const data = toolErrorData(error);
        return { isError: true, content: [{ type: "text", text: `${data.message}. ${data.next}` }], structuredContent: { error: data } };
      }
    }
  );
}
