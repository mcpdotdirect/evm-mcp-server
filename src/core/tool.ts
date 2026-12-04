/**
 * A tool as plain data and a function, with nothing MCP-specific: the MCP server registers it,
 * the CLI calls it, and library users import it from `./core`.
 */
import type { z } from 'zod';
import type { ToolResult } from './output.js';

/** Transport-neutral behaviour hints; the MCP layer maps them to tool annotations. */
export interface ToolHints {
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
  /** Reaches outside the server (an RPC node, an explorer). */
  openWorld: boolean;
}

export const READ_ONLY: ToolHints = { readOnly: true, destructive: false, idempotent: true, openWorld: true };

export interface ToolDefinition<Input extends z.ZodObject = z.ZodObject, Data extends object = object> {
  name: string;
  title: string;
  description: string;
  input: Input;
  hints: ToolHints;
  run(input: z.infer<Input>): Promise<ToolResult<Data>>;
}

export function defineTool<Input extends z.ZodObject, Data extends object>(tool: ToolDefinition<Input, Data>): ToolDefinition<Input, Data> {
  return tool;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = ToolDefinition<any, any>;
