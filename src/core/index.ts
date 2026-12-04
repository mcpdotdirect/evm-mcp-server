/**
 * The library entry, published as `@mcpdotdirect/evm-mcp-server/core`. Every tool is a plain
 * definition: a name, a Zod input schema, behaviour hints and a `run` function. Each exported
 * `run` redacts configured secrets from its answer and from any error, as the MCP server does.
 * `callTool` also validates the input first, for callers that do not check it themselves.
 */
import { EvmError, toEvmError } from './errors.js';
import type { ToolResult } from './output.js';
import { redactError, redactValue } from './redact.js';
import type { AnyTool } from './tool.js';
import * as definitions from './tools/index.js';

export { EvmError, type EvmErrorCode } from './errors.js';
export type { Amount, Meta, ToolResult } from './output.js';
export type { AnyTool, ToolDefinition, ToolHints } from './tool.js';

/** A copy of a tool whose `run` never returns or throws a configured secret. */
function redacting(tool: AnyTool): AnyTool {
  return {
    ...tool,
    async run(input: unknown) {
      try {
        return redactValue(await tool.run(input));
      } catch (error) {
        throw redactError(toEvmError(error));
      }
    },
  };
}

/** Every tool, in the order the MCP server lists them, each with a redacting `run`. */
export const tools: readonly AnyTool[] = definitions.toolDefinitions.map(redacting);

/** The redacting copy of a tool, with the tool's own type. */
const exported = <T extends AnyTool>(tool: T): T => tools[definitions.toolDefinitions.indexOf(tool)] as T;

export const chainsTool: typeof definitions.chainsTool = exported(definitions.chainsTool);
export const inspectTool: typeof definitions.inspectTool = exported(definitions.inspectTool);
export const tokenTool: typeof definitions.tokenTool = exported(definitions.tokenTool);
export const balancesTool: typeof definitions.balancesTool = exported(definitions.balancesTool);
export const explainTxTool: typeof definitions.explainTxTool = exported(definitions.explainTxTool);
export const readTool: typeof definitions.readTool = exported(definitions.readTool);
export const sourceTool: typeof definitions.sourceTool = exported(definitions.sourceTool);
export const prepareTool: typeof definitions.prepareTool = exported(definitions.prepareTool);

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
