/**
 * Every tool as defined, in the order the MCP server lists them. Their `run` does not redact:
 * the MCP server redacts what it sends, and the library entry (`src/core/index.ts`) exports
 * redacting copies.
 */
import type { AnyTool } from '../tool.js';
import { balancesTool } from './balances.js';
import { chainsTool } from './chains.js';
import { explainTxTool } from './explain-tx.js';
import { inspectTool } from './inspect.js';
import { prepareTool } from './prepare.js';
import { readTool } from './read.js';
import { sourceTool } from './source.js';
import { tokenTool } from './token.js';

export { balancesTool, chainsTool, explainTxTool, inspectTool, prepareTool, readTool, sourceTool, tokenTool };

export const toolDefinitions: readonly AnyTool[] = [chainsTool, inspectTool, tokenTool, balancesTool, explainTxTool, readTool, sourceTool, prepareTool];
