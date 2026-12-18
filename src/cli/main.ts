/**
 * evm-cli: the server's tools from a shell, for agents that have one and for scripts.
 *
 *   evm-cli tools [--json]
 *   evm-cli <tool> --help
 *   evm-cli <tool> [--<parameter> <value>]... [--json]
 *   evm-cli wallet <create|import|list|address>
 *
 * The summary goes to stdout, or the whole result as JSON with --json. Errors go to stderr. The
 * exit code is 0 for an answer, 1 when the tool returns an error, and 2 when the command line
 * itself is wrong. Answers and errors are redacted as the MCP server's are.
 */
import { z } from 'zod';
import { loadChainRegistry } from '../core/chains.js';
import { toolErrorData } from '../core/errors.js';
import { callTool, findTool, tools, type AnyTool } from '../core/index.js';
import { redactError } from '../core/redact.js';
import { redactSecrets, validateRpcOverrides } from '../core/rpc.js';
import { walletCommand } from './wallet.js';

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

const processIo: Io = {
  out: text => void process.stdout.write(text),
  err: text => void process.stderr.write(text),
};

/** The parts of a tool's JSON Schema the command line reads. */
interface Schema {
  type?: string;
  items?: Schema;
  enum?: unknown[];
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
}

class UsageError extends Error {}

const USAGE = `Usage:
  evm-cli tools [--json]                          List the tools
  evm-cli <tool> --help                           Show a tool's parameters
  evm-cli <tool> [--<parameter> <value>]... [--json]
                                                  Run a tool
  evm-cli wallet --help                           Create, import and list keystores

A parameter is passed as --name value, or --name=value for a value that starts with --. An array
parameter takes its flag once per item, or once with a JSON array of every item: for read's args,
a single array argument is --args '[["0xa","0xb"]]'.

The summary is printed, or the whole result as JSON with --json. Chains, RPC endpoints and
explorer keys come from the same environment variables as the MCP server (EVM_RPC_<chainId>,
EVM_CHAINS_FILE, ETHERSCAN_API_KEY).
`;

function schemaOf(tool: AnyTool): Schema {
  return z.toJSONSchema(tool.input, { io: 'input' }) as Schema;
}

const kebab = (name: string) => name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);

function placeholder(schema: Schema): string {
  if (schema.enum) return `<${schema.enum.join('|')}>`;
  if (schema.type === 'array') return `${placeholder(schema.items ?? {})}...`;
  return `<${schema.type ?? 'json'}>`;
}

function toolHelp(tool: AnyTool): string {
  const schema = schemaOf(tool);
  const required = new Set(schema.required ?? []);
  const lines = Object.entries(schema.properties ?? {}).map(([name, property]) =>
    `  --${kebab(name)} ${placeholder(property)}${required.has(name) ? ' (required)' : ''}\n      ${property.description ?? ''}`);
  return `${tool.name}: ${tool.title}\n\n${tool.description}\n\nParameters:\n${lines.join('\n') || '  none'}\n\nAdd --json for the whole result as JSON.\n`;
}

/** A value for a parameter of `schema`, from its text on the command line. */
function scalar(name: string, schema: Schema, raw: string): unknown {
  if (schema.type === 'string') return raw;
  // Plain decimals only; anything else goes to the schema as text, which refuses it.
  if (schema.type === 'integer' || schema.type === 'number') return /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
  if (schema.type === 'boolean') return raw === 'true' ? true : raw === 'false' ? false : raw;
  if (schema.type === 'object' || schema.type === 'array' || /^\s*[[{]/.test(raw)) {
    try {
      return JSON.parse(raw);
    } catch {
      if (schema.type === 'object' || schema.type === 'array') throw new UsageError(`--${kebab(name)} takes JSON, and ${JSON.stringify(raw.slice(0, 80))} does not parse`);
    }
  }
  return raw;
}

/** The tool's input from `--name value` pairs, and whether --json was given. */
export function parseArguments(tool: AnyTool, argv: readonly string[]): { input: Record<string, unknown>; json: boolean } {
  const properties = schemaOf(tool).properties ?? {};
  const byFlag = new Map(Object.keys(properties).flatMap(name => [[name, name], [kebab(name), name]] as const));
  const given = new Map<string, string[]>();
  let json = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--json') {
      json = true;
      continue;
    }
    const match = /^--([^=]+)(?:=([\s\S]*))?$/.exec(arg);
    if (!match) throw new UsageError(`Unexpected argument ${JSON.stringify(arg)}; parameters are passed as --name value`);
    const name = byFlag.get(match[1]);
    if (!name) throw new UsageError(`${tool.name} has no parameter --${match[1]}; run evm-cli ${tool.name} --help`);
    let raw = match[2];
    if (raw === undefined) {
      // A flag where a value should be means the value is missing; --name=--x passes one that starts with --.
      if (index + 1 >= argv.length || argv[index + 1].startsWith('--')) throw new UsageError(`--${match[1]} needs a value`);
      raw = argv[++index];
    }
    given.set(name, [...given.get(name) ?? [], raw]);
  }
  const input: Record<string, unknown> = {};
  for (const [name, raws] of given) {
    const property = properties[name];
    if (property.type === 'array') {
      // Once with a JSON array is the whole array; otherwise each flag is one item.
      const whole = raws.length === 1 && /^\s*\[/.test(raws[0]) ? scalar(name, property, raws[0]) : undefined;
      input[name] = Array.isArray(whole) ? whole : raws.map(raw => scalar(name, property.items ?? {}, raw));
    } else {
      if (raws.length > 1) throw new UsageError(`--${kebab(name)} was given ${raws.length} times; it takes one value`);
      input[name] = scalar(name, property, raws[0]);
    }
  }
  return { input, json };
}

function listTools(json: boolean): string {
  if (json) {
    return `${JSON.stringify(tools.map(tool => ({ name: tool.name, title: tool.title, description: tool.description, hints: tool.hints, inputSchema: schemaOf(tool) })), null, 2)}\n`;
  }
  const width = Math.max(...tools.map(tool => tool.name.length));
  return `${tools.map(tool => `${tool.name.padEnd(width)}  ${tool.title}`).join('\n')}\n`;
}

/**
 * Runs the command line and returns its exit code. Everything written passes through redaction,
 * since a mistyped command line can carry a configured URL or key back out in an error.
 */
export async function main(argv: readonly string[], io: Io = processIo): Promise<number> {
  const safe: Io = { out: text => io.out(redactSecrets(text)), err: text => io.err(redactSecrets(text)) };
  try {
    return await run(argv, safe);
  } catch (error) {
    safe.err(`Error INTERNAL: ${toolErrorData(redactError(error)).message}\n`);
    return 1;
  }
}

async function run(argv: readonly string[], io: Io): Promise<number> {
  const [command, ...rest] = argv;
  if (command === undefined) {
    io.err(USAGE);
    return 2;
  }
  if (command === '--help' || command === '-h' || command === 'help') {
    io.out(USAGE);
    return 0;
  }
  if (command === 'wallet') return walletCommand(rest, io);
  if (command === 'tools') {
    if (rest.some(arg => arg !== '--json')) {
      io.err(`evm-cli tools takes only --json\n`);
      return 2;
    }
    io.out(listTools(rest.includes('--json')));
    return 0;
  }
  const tool = findTool(command);
  if (!tool) {
    io.err(`There is no tool named ${JSON.stringify(command)}. evm-cli tools lists them.\n`);
    return 2;
  }
  if (rest[0] === '--help' || rest[0] === '-h' || rest.at(-1) === '--help') {
    io.out(toolHelp(tool));
    return 0;
  }
  let parsed: ReturnType<typeof parseArguments>;
  try {
    parsed = parseArguments(tool, rest);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.err(`${error.message}\n`);
    return 2;
  }
  try {
    // A broken chains file or RPC override stops the command, as it stops the server.
    loadChainRegistry();
    validateRpcOverrides();
    const result = await callTool(tool, parsed.input);
    io.out(parsed.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.summary}\n`);
    return 0;
  } catch (error) {
    const data = toolErrorData(redactError(error));
    io.err(parsed.json ? `${JSON.stringify({ error: data }, null, 2)}\n` : `Error ${data.code}: ${data.message}. ${data.next}\n`);
    return 1;
  }
}
