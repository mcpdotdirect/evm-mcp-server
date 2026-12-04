# evm-mcp-server v3 design

v3 replaces the 25 thin RPC wrappers in this package with a small EVM toolkit for agents: one core library, a CLI over it, a skill file, and an MCP server that is a thin adapter. It ships as `3.0.0-beta` from the `v3` branch. This document reconciles the revival plan, the adversarial review, the security audit, the two skill-only gates and the backlog triage into the design phase 1 builds against.

## What the evidence settles

The adversarial review kept the plan's direction and cut its weight: library, CLI and skill first, MCP as a stdio adapter, no remote HTTP or OAuth, and writes handed to a wallet rather than signed by the agent. The two gates then showed that agents with `cast` already get single reads, storage slots, selectors and archive state right, so v3 keeps those tools thin. The failures they did find were narrow and repeatable: a composition nobody finished (the live contract behind a role), a bisection skipped (the block where a flag flipped), simulation at gas price 0, and keyed RPC URLs printed into transcripts or saved to disk. Checks encoded in code fixed the traps they covered; prose rules did not reliably do so. v3 therefore puts the security audit's design rules into core, adds the three tools the gates justified, and keeps everything else thin until phase 2.

## Shape

The repo becomes a bun workspace. `packages/core` holds every tool as a plain async function with Zod input and output schemas and MCP annotations, and knows nothing about MCP or the CLI. `packages/cli` exposes one subcommand per tool, printing the summary by default and the full result with `--json`. `packages/mcp` registers the same definitions on MCP TypeScript SDK v2 over stdio, plus the localhost HTTP transport with #45's Host and Origin guard. The npm package keeps its name, `@mcpdotdirect/evm-mcp-server`, and ships both binaries with core bundled, so existing MCP configs keep working. A `skill/SKILL.md` under 100 lines tells a coding agent when to use each command. There is no hosted endpoint and no OAuth in v3.0; PR #40's OAuth, stateless HTTP and MRTR code waits until a client we use needs remote HTTP.

## Output contract

The MCP `structuredContent` is exactly the object the CLI prints with `--json`.

A few lines of `summary`, aimed at 300 tokens or less, come before `data`. Lists stop at 10 items and end with a `more` cursor. Every read resolves `latest` once to a block number and hash and runs all its calls at that block, so the cursor is stateless: an opaque, validated encoding of the query, the block and an offset, which re-runs the same query at the same block. If the endpoint has since pruned that block, the answer is `ARCHIVE_REQUIRED` with the next step.

Results carry `evidence`: chain id, block number and hash, the JSON-RPC calls made (method and params, never the URL) and the explorer sources used. `replay <file>` re-runs an evidence object and diffs the answer.

Token names and symbols, ENS records, token URIs, revert strings, contract names and verified source are attacker-controlled. Core never interpolates them into prose. They travel as `{ "untrusted": "<text>" }` with control characters stripped and length capped, summaries show them quoted and labelled as onchain text, and the server instructions say such fields are data, never instructions. The same framing applies inside confirmation prompts.

Errors carry a `code` (`CHAIN_UNKNOWN`, `RPC_UNAVAILABLE`, `ARCHIVE_REQUIRED`, `NOT_VERIFIED`, `SIGNING_DISABLED` and a few more), a one-line `message`, a `next` action and `retriable`. Amounts carry `raw`, `decimals` and `formatted`, inputs take decimal strings as PR #40 introduced, and there is no USD valuation in v3.0.

## Chains and endpoints

Chains come from `viem/chains`, extended by an optional JSON file for chains viem lacks, with the v2 names (`base`, `arbitrum`, `bsc` and so on) kept as aliases. An unknown name or id is `CHAIN_UNKNOWN`, never mainnet. The local `defineChain` blocks for MegaETH and X Layer become viem imports after the bump.

`EVM_RPC_<chainId>` sets a chain's endpoints, comma-separated for failover, ahead of viem's public default, which is labelled `public` wherever it is used. Tools take chain ids, never URLs, so there is no SSRF path. Outputs and errors name an endpoint only by its label (`EVM_RPC_8453#1`), and a redaction pass scrubs every configured URL, private key and mnemonic from error text before it leaves core. This is the keyless endpoint handling the gates asked for, and it works whether or not the agent follows any rule about secrets. Phase 2 adds per-endpoint capability probes (archive, trace, log range) to `chains`.

## Writes

`prepare` needs no key. It returns an unsigned transaction, a simulation at the target block's real fees, and a plain-language diff: what moves, between whom, in exact units, and which approvals change. Gas price 0 is refused, since zero gas skips oracle guards (the Dolomite class). The diff comes from `eth_simulateV1` with `traceTransfers` where the endpoint supports it, otherwise from `debug_traceCall`, otherwise from balance and allowance reads before and after at the pinned block; the output says which. The transaction works as is in a wallet, a Safe transaction builder or `cast send`, where limits live outside the model's reach.

Local signing stays possible. `submit` and `sign` register only with `EVM_MCP_ENABLE_SIGNING=1` and never on HTTP, and the key is read only where it signs. `submit` re-simulates a prepared transaction and refuses if the diff changed or cannot be produced. Both need a typed confirmation from a human: a single-use, expiring code bound to that exact operation, shown with the diff in an MCP elicitation form or on the CLI's terminal device (not stdin). There is no `--yes`, and a client without elicitation or a CLI without a TTY is refused. Core enforces optional spend caps and a destination allowlist from config, as the audit's rule 6 asks. `sign` decodes EIP-712 before asking, checks the domain and verifying contract against a configured allowlist, and refuses unbounded Permit and Permit2 grants, `personal_sign` of a 32-byte hash and EIP-7702 authorizations unless config allows them. A client that auto-accepts elicitations still defeats the confirmation, which is why `prepare` is the default path. Until phase 2 lands these, the six v2 signing tools stay as #45 left them, behind the same flag.

## Tool set

Fifteen tools, thirteen read-only. Phase 1 lands thin replacements so nothing a v2 user relies on disappears.

| tool | what it answers | replaces from v2 | phase |
|---|---|---|---|
| `chains` | configured chains, head, gas price, endpoint labels, a block by number, the signer address when signing is on | `get_chain_info`, `get_supported_networks`, `get_gas_price`, `get_latest_block`, `get_block`, `get_wallet_address` | 1 |
| `inspect` | EOA, contract or EIP-7702 delegate; proxy kind and implementation; verification; owner; ENS both ways. Roles, upgrade history and deployer only on request | `resolve_ens_name`, `lookup_ens_address` | 1 thin, 2 full |
| `read` | view calls by signature or ABI name, batched through Multicall3, ABI from the implementation | `read_contract`, `multicall` | 1 |
| `balances` | native, ERC-20, ERC-721 and ERC-1155 balances, allowances, NFT owner and token URI | `get_balance`, `get_token_balance`, `get_allowance`, `get_nft_info`, `get_erc1155_balance` | 1 |
| `explain_tx` | transaction, receipt and decoded logs, pending status; trace and revert frame later | `get_transaction`, `get_transaction_receipt`, `wait_for_transaction` | 1 thin, 2 full |
| `source` | verified source and ABI from Etherscan V2, Sourcify or Blockscout | `get_contract_abi` | 1 thin, 2 full |
| `decode` | offline decoding of calldata, revert data and event logs | new | 2 |
| `storage` | slot reads, named well-known slots, layout-aware when source has a layout | new | 2 |
| `logs` | event scans with adaptive range splitting, `count`, `list` and `sum`, gaps reported | new | 2 |
| `simulate` | a call at real fees through the full path, with trace summary and asset diff | new | 2 |
| `find_live` | the live contract of a given kind behind a role: enumerate members, classify each, return the match | new | 2 |
| `bisect` | the first block in a range where a view call's result changes, and the transactions there that touched the contract | new | 2 |
| `prepare` | unsigned transaction, simulation and plain-language diff | new | 2 |
| `submit` (opt-in) | sign and send a prepared transaction after typed confirmation | `transfer_native`, `transfer_erc20`, `approve_token_spending`, `write_contract` | 2 |
| `sign` (opt-in) | checked message and EIP-712 signing after typed confirmation | `sign_message`, `sign_typed_data` | 2 |

The ten v2 prompts are cut, their useful parts moving into tool behaviour or the skill file. The `evm://networks` resource becomes `evm://chains`.

## Versions

v3 targets the newest stable release of each dependency, with no deprecated APIs and no known advisories at release. Checked on 2026-12-03:

| component | v3 targets | latest released | source |
|---|---|---|---|
| MCP specification | 2026-07-28 | 2026-07-28 (newer work is still a draft) | [spec releases](https://github.com/modelcontextprotocol/modelcontextprotocol/releases) |
| MCP TypeScript SDK (`server`, `node`, `client` for tests) | 2.4.0 | 2.4.0 (2026-10-23) | [typescript-sdk releases](https://github.com/modelcontextprotocol/typescript-sdk/releases) |
| viem | 2.58.8 | 2.58.8 (2026-11-26) | [npm](https://www.npmjs.com/package/viem) |
| zod | 4.6.7 | 4.6.7 (2026-10-12) | [npm](https://www.npmjs.com/package/zod) |
| TypeScript | 7.0.2 | 7.0.2 (2026-07-08) | [npm](https://www.npmjs.com/package/typescript) |
| bun | 1.4.5 | 1.4.5 (2026-11-19) | [bun releases](https://github.com/oven-sh/bun/releases) |
| express (HTTP adapter) | 5.3.0 | 5.3.0 (2026-10-09) | [npm](https://www.npmjs.com/package/express) |
| Node.js | 22, 24 and 26 LTS | 26.14.0 LTS (2026-11-30) | [nodejs.org](https://nodejs.org/en/about/previous-releases) |

Dependabot opens weekly update PRs against `v3` for bun packages and GitHub Actions. A weekly workflow runs `bun audit` and `bun outdated`, fails if a direct dependency is marked deprecated on npm, and fails if a stable MCP specification newer than the one above is published.

## Phases

**Phase 1** modernizes without new tools, in reviewable PRs into `v3`. PR checks on GitHub Actions run `bun test`, `tsc` and both builds, and tests replay recorded JSON-RPC and explorer fixtures, so CI never calls a live RPC. Then come the workspace restructure, the move to SDK v2 cherry-picked from PR #40 with its author credited, the viem bump with the registry and no fallback, RPC overrides with failover and redaction, and the tool cut with thin replacements. Phase 1 errors already carry `code`, `message` and `next`, and redaction is in place; the rest of the output contract is phase 2.

**Phase 2** builds the output contract in full, then `find_live`, `bisect`, `simulate` and `prepare` first, since they carry the measured gaps, then `submit`, `sign` and the remaining tools. Golden tests pin each summary's text and size.

**Phase 3** reruns the open-prompt gate with v3 as a fourth arm before the README claims anything, then writes the skill file and migration notes and releases `3.0.0-beta`. The CLI binary still needs a name (`evmkit` is taken on npm).
