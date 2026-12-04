import packageInfo from "../../package.json" with { type: "json" };

export const SERVER_INFO = {
  name: "evm-mcp-server",
  version: packageInfo.version,
} as const;

/** The MCP revision the server is built for; 2025-11-25 clients are still served. */
export const MODERN_PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSION = "2025-11-25";

export const SERVER_INSTRUCTIONS =
  "Use the EVM tools to inspect supported chains, resolve ENS names, and read balances, tokens, transactions and contract data. This server does not sign or send transactions.";
