/**
 * The library entry, published as `@mcpdotdirect/evm-mcp-server/core`. Every tool is a plain
 * definition: a name, a Zod input schema, behaviour hints and a `run` function. `callTool` is the
 * way in for callers that do not check input themselves: it validates the input, runs the tool,
 * and redacts configured secrets from the answer and from any error, as the MCP server does.
 */
import { EvmError, toEvmError } from './errors.js';
import type { ToolResult } from './output.js';
import { redactError, redactValue } from './redact.js';
import type { ToolDefinition } from './tool.js';
import { balancesTool } from './tools/balances.js';
import { chainsTool } from './tools/chains.js';
import { explainTxTool } from './tools/explain-tx.js';
import { inspectTool } from './tools/inspect.js';
import { prepareTool } from './tools/prepare.js';
import { readTool } from './tools/read.js';
import { sourceTool } from './tools/source.js';
import { tokenTool } from './tools/token.js';

export { EvmError, type EvmErrorCode } from './errors.js';
export type { Amount, Meta, ToolResult } from './output.js';
export type { ToolDefinition, ToolHints } from './tool.js';
export { balancesTool, chainsTool, explainTxTool, inspectTool, prepareTool, readTool, sourceTool, tokenTool };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyTool = ToolDefinition<any, any>;

/** Every tool, in the order the MCP server lists them. */
export const tools: readonly AnyTool[] = [chainsTool, inspectTool, tokenTool, balancesTool, explainTxTool, readTool, sourceTool, prepareTool];

export function findTool(name: string): AnyTool | undefined {
  return tools.find(tool => tool.name === name);
}

/**
 * Runs a tool by name or definition. Input that does not match the tool's schema is refused as
 * INVALID_INPUT. Every failure is thrown as an EvmError with a code, the next step and whether a
 * retry may help, and neither it nor the result carries a configured secret.
 */
export async function callTool(tool: string | AnyTool, input: unknown = {}): Promise<ToolResult> {
  try {
    const definition = typeof tool === 'string' ? findTool(tool) : tool;
    if (!definition) {
      throw new EvmError('INVALID_INPUT', `There is no tool named ${JSON.stringify(tool)}`, `Use one of ${tools.map(entry => entry.name).join(', ')}`);
    }
    const parsed = definition.input.safeParse(input);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue: { path: PropertyKey[]; message: string }) => `${issue.path.map(String).join('.') || 'input'}: ${issue.message}`).join('; ');
      throw new EvmError('INVALID_INPUT', `The input does not fit ${definition.name}: ${issues}`, 'Correct the input and call again');
    }
    return redactValue(await definition.run(parsed.data));
  } catch (error) {
    throw redactError(toEvmError(error));
  }
}
