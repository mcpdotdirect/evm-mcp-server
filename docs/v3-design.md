# evm-mcp-server v3 design

v3 keeps what v2 is, one MCP server that lets any agent or chat app read and act on EVM chains, and rebuilds it for the people who use it today. It is a semver-major release: work lands on the `v3` branch, release candidates go to npm's `next` tag, and `3.0.0` ships from `main`.

## Who it's for and what they do

v2 has 381 stars, 103 forks and 384 npm downloads in November 2026 (837 at the July peak), near `@bnb-chain/mcp` (930) and below `@alchemy/mcp-server` (2,332).

**Chat-app users** add it to Claude Desktop, Claude Code, Cursor or VS Code and ask plain questions: what does this wallet hold, what happened in this transaction, what does this contract return, who is `vitalik.eth`, send 50 USDC to this address. ChatGPT and claude.ai only add remote servers, so they cannot use v2 today. **Developers wiring agents** fork it for one chain (Sei, Flow, Swan, Lumia) or to plug in their own RPC provider. In the backlog, twelve issues and PRs ask for more chains, four for key handling, three fix HTTP, one adds an RPC provider and one asks for a check before broadcast. Competitors are hosted and keyed (Alchemy, thirdweb), and differ on sending: BNB Chain's server asks for a confirmation token, while Coinbase AgentKit says it enforces no approval or spend cap.

## An MCP server first

The MCP server is the product. Install stays one command, `npx -y @mcpdotdirect/evm-mcp-server`, with no keys required, plus a `.mcpb` bundle for Claude Desktop, and the README gives copy-paste config for Claude Desktop, Claude Code (`claude mcp add`), Cursor, VS Code and Windsurf. Read-only v2 client configs keep working; what breaks is listed under the launch plan.

It stays one npm package with internal modules: `src/core` holds every tool as a function with Zod schemas and transport-neutral hints (read-only, destructive, idempotent), `src/mcp` registers them, and `src/cli` wraps the same functions for agents with a shell and for tests. The package exports `./core` for library users and ships two binaries.

The server speaks MCP 2026-07-28 and still serves 2025-11-25 clients through SDK v2's dual-era stdio. The optional HTTP transport is stateless, as 2026-07-28 requires: the SDK's `createMcpHandler` behind `@modelcontextprotocol/node`'s `toNodeHandler` on `node:http`. It validates Host and Origin on every request and exits at startup if `MCP_HOST` or an allowed host is not loopback. In 3.0, HTTP serves local clients only; remote serving waits for 3.1.

**A hosted read-only endpoint** would reach ChatGPT and claude.ai users with the read tools and `prepare`, anonymous and rate-limited. A paid RPC plan and explorer key dominate the cost, an estimated $60 to $250 a month at a few hundred thousand requests, plus watching for abuse. It lands in **3.1**, which adds bearer authentication for the server and an explicit flag for a public address that only serves the read-only toolset.

## What v3 does better

Each of v2's 25 tools maps to one of ten 3.0 tools, which answer in a few lines of plain language with structured data behind them.

| v3 tool | what a user gets | replaces from v2 |
|---|---|---|
| `balances` | for an owner, native and ERC-20 balances across chains with USD values, and allowances; for a token contract and id, the NFT's owner, metadata or ERC-1155 balance | `get_balance`, `get_token_balance`, `get_allowance`, `get_nft_info`, `get_erc1155_balance` |
| `token` | a token's name, symbol, decimals, supply, price and verification | new |
| `explain_tx` | who called what, tokens moved, approvals changed, fee in native and USD, why it reverted, or that it is still pending so the agent can ask again | `get_transaction`, `get_transaction_receipt`, `wait_for_transaction` |
| `inspect` | wallet, contract or delegated wallet, ENS both ways, proxy kind and implementation (Diamond facets too), verified or not | `resolve_ens_name`, `lookup_ens_address` |
| `read` | view calls by name or signature with the ABI fetched (per selector on Diamonds), through Multicall3 where the chain has it | `read_contract`, `multicall` |
| `source` | verified source and ABI from Etherscan V2, Sourcify's v2 API or Blockscout | `get_contract_abi` |
| `chains` | supported chains, head block, gas price, a block by number, and the signing address when signing is on (stdio only) | `get_chain_info`, `get_supported_networks`, `get_gas_price`, `get_latest_block`, `get_block`, `get_wallet_address` |
| `prepare` | a transfer, approval or call simulated at real fees, its effect, and the unsigned transaction | the preparation half of the four write tools |
| `submit` (opt-in) | send a prepared transaction once the human confirms, wait a bounded time and explain the receipt, or return the hash as pending | `transfer_native`, `transfer_erc20`, `approve_token_spending`, `write_contract` |
| `sign` (opt-in) | sign a decoded message or EIP-712 payload that policy allows and the human confirms | `sign_message`, `sign_typed_data` |

`bisect` (the first block where a view call's result changes, and the transactions there), `decode`, `storage` and `logs` follow in 3.1 as advanced tools; the live-deployment finder stays an internal script. Three v2 prompts stay as slash-command entry points for chat users (`analyze_wallet`, `diagnose_transaction` and `explore_contract`, rewritten onto the new tools) and the other seven are cut.

New capabilities, ranked by demand against effort:

| capability | demand signal | effort | release |
|---|---|---|---|
| every chain viem ships, plus a chains file | 12 backlog items, single-chain forks | small (phase 1) | 3.0 |
| your own RPC per chain | an Alchemy PR, a QuickNode fork | small (phase 1) | 3.0 |
| safe sending with confirmation and spend caps | BNB's preview flow, AgentKit's stated gap, #43 | medium | 3.0 |
| portfolio across chains with prices | Alchemy, thirdweb, GOAT | medium | 3.0 |
| plain-language transaction explanations | v2's most involved prompt, competitors | medium | 3.0 |
| gas estimates with USD cost | v2's gas tool, every send | small | 3.0 |
| transaction history for an address | competitors | medium, needs an explorer key | 3.1 |
| hosted read-only endpoint | Alchemy and thirdweb are hosted, #31 | medium plus running cost | 3.1 |
| swap and bridge quotes | thirdweb, GOAT | large, with liability | 3.2 at the earliest, quotes before execution |

Prices come from DefiLlama's keyless coins API, batched and cached; a price below DefiLlama's 0.8 confidence score, or none at all, is reported as missing. Without keys, `balances` checks curated token lists for the 15 busiest chains, plus Blockscout's keyless API where an instance exists. An Etherscan key adds tokens from the address's transfer history (`tokentx`), on the chains its free plan covers, which exclude Base, BNB Chain, OP, Avalanche, Gnosis and HyperEVM. Each result names its method, says when the list may be incomplete, and returns the chains that answered when others time out.

## Sending safely

Sending stays in 3.0 because users rely on it. Every rule below lives in `src/core`, so no adapter can skip it.

`prepare` needs no key and is the default. It simulates at the target block's real fees, refuses gas price 0, and hands the transaction off four ways: an EIP-681 link a wallet opens, a Safe Transaction Builder batch file, a `cast send` command and the raw fields. Coverage depends on the endpoint. `eth_simulateV1` with `traceTransfers` returns every log plus native transfers but no inner call tree; `debug_traceCall` with the call tracer returns the call tree, delegatecalls included, and its logs; neither shows a storage write that emits no event. Logs are decoded for transfers, `Approval` and `ApprovalForAll`, calls are named by selector (`upgradeTo`, `transferOwnership`, Safe owner and module changes), and an unlimited approval or `setApprovalForAll` is flagged first. With neither method, `prepare` says the transaction was not simulated.

`submit` sends only a transaction whose every effect is classified. With `eth_simulateV1` alone, that covers direct native and ERC-20 transfers and approvals; any other contract call needs `debug_traceCall`. A selector counts as known when the verified ABI of the called contract, or of its implementation, resolves it; an unknown selector anywhere in the call tree refuses. A delegatecall is allowed only from a listed contract to its current implementation (EIP-1967 including beacons, EIP-1822, EIP-1167 clones, Safe singletons and Diamond facets), which the confirmation shows with its verification status. It re-simulates before sending and refuses if the effect changed or could not be simulated. State can still change before inclusion, and the caps bound that.

`submit` and `sign` exist only in the MCP server over stdio. HTTP is excluded, and so is the CLI, where an agent with a shell can drive a pseudo-terminal and answer its own prompt. They register only when `EVM_MCP_ENABLE_SIGNING=1` is set, and then the server refuses to start unless `EVM_SIGNING_POLICY` names a valid policy file; a policy without the flag is ignored. The key comes from `EVM_PRIVATE_KEY` or `EVM_MNEMONIC` in the client's server config, as in v2. The policy fails closed:

- destinations come from an allowlist;
- every asset, native currency included, needs a cap per transaction and per rolling 24 hours in its own units, never USD, so a missing price cannot open it;
- fees come from the chain, an agent cannot raise them past twice the current estimate, and the maximum fee (`gas` times `maxFeePerGas`) counts against the native cap;
- approvals, EIP-2612 permits and every Permit2 grant (`PermitSingle`, `PermitBatch`, `PermitTransferFrom`, `PermitBatchTransferFrom`) count against the caps and go only to listed spenders, so an unlimited approval or `setApprovalForAll` refuses;
- caps apply to the simulated effect of every call, so an allowlisted contract that would move an uncapped asset is refused;
- typed data needs a listed verifying contract and chain id;
- `personal_sign` is off unless the policy turns it on, optionally limited to listed sign-in domains.

Spending is recorded as timestamped entries in a local ledger file that parallel servers share, and the rolling window sums them. A send takes the lock, debits the ledger, releases the lock and only then broadcasts. The debit comes back, under the lock again, only when the node explicitly rejects the transaction; a timeout or an unclear reply counts as accepted. `sign` debits a permit before returning the signature and never refunds it. The lock records its process id and expires, so a crashed server cannot wedge it. Deleting the ledger resets the window. The policy stops a prompt-injected agent only if that agent cannot write the policy or ledger and cannot read the client config holding the key; the README says to keep them outside any agent's file access and fund the key with no more than the caps.

Confirmation uses MCP's multi round-trip pattern for both `submit` and `sign`. Before asking, the tool checks that the client declared form elicitation, since the SDK otherwise fails the call with `-32021` and the handoff would be lost. A client without it, a human who declines or cancels, and a reply with no form all get a refusal carrying `prepare`'s handoff, so the human can sign in their own wallet. Otherwise the tool returns `input_required` with a form showing the effect, highest-risk item first and short enough not to be truncated, and a single-use code the human types back. The request state is HMAC-sealed, bound to that operation, single-use and valid for five minutes (PR #40's codec). Its digest is extended beyond #40's tool name and arguments to the first round's effect, resolved addresses and fee bounds, so the second round can tell whether anything changed. Its key and nonces live in the process, which fits stdio. For 2025-11-25 clients the SDK's internal legacy shim (`LegacyInputRequiredShim` in `@modelcontextprotocol/server` 2.4.0, not exported) sends the same form as `elicitation/create`. A client that auto-accepts forms defeats this step, which is why the policy is mandatory. Claude Code and VS Code's Copilot document form elicitation; Claude Desktop, Cursor and Windsurf are tested in phase 2 and the README lists the result. Once broadcast, a receipt wait that times out returns success with the hash and a pending status, never an error an agent might answer by sending again.

`sign` decodes every payload and refuses unlisted domains, domains without a chain id, Seaport orders, `SafeTx` payloads, `personal_sign` unless the policy enables it and always for a 32-byte hash, EIP-7702 authorizations, and Permit or Permit2 grants above a cap or to an unlisted spender.

The six v2 signing tools, which act without confirmation, leave the `v3` branch in phase 1. v2 users keep them on `main` until `3.0.0` is released.

## How every result reads

The text content is a short plain-language summary. `structuredContent` carries the data, a `meta` object (chain id, block number and hash, endpoint label, sources) and `truncated` when a list was cut; lists take `limit` and `offset`. Amounts come out as `{raw, decimals, formatted}` and go in as decimal strings, never floats. Token names, ENS records, revert strings and other onchain text are attacker-controlled: control and bidirectional-override characters are stripped, quotes escaped, length capped at 256, and a token symbol always appears next to its checksummed address. Verified source keeps its formatting inside a fenced block with explicit truncation. Errors carry a `code`, a message, the `next` step and whether a retry may help.

An unknown chain is an error, never a silent switch to mainnet, and ENS names resolve on Ethereum mainnet whatever chain a tool targets. The operator owns the RPC: `EVM_RPC_<chainId>` sets a chain's endpoints with failover, `EVM_CHAINS_FILE` adds chains, and viem's public default is labelled `public`. Tools take a chain id or name, never a URL, endpoints appear only by label (`EVM_RPC_8453#1`), and every result is scrubbed of configured URLs, private keys, mnemonics and `ETHERSCAN_API_KEY`.

## Versions

v3 targets the newest stable release of each dependency, with no deprecated APIs and no known advisories at release. Checked on 2026-12-03:

| component | v3 targets | latest released | source |
|---|---|---|---|
| MCP specification | 2026-07-28, serving 2025-11-25 clients too | 2026-07-28 | [spec releases](https://github.com/modelcontextprotocol/modelcontextprotocol/releases) |
| `@modelcontextprotocol/server` | 2.4.0 | 2.4.0 (2026-10-23) | [npm](https://www.npmjs.com/package/@modelcontextprotocol/server) |
| `@modelcontextprotocol/node` (HTTP) | 2.1.2 | 2.1.2 (2026-10-23) | [npm](https://www.npmjs.com/package/@modelcontextprotocol/node) |
| `@modelcontextprotocol/client` (tests) | 2.4.0 | 2.4.0 (2026-10-23) | [npm](https://www.npmjs.com/package/@modelcontextprotocol/client) |
| viem | 2.58.8 | 2.58.8 (2026-11-26) | [npm](https://www.npmjs.com/package/viem) |
| zod | 4.6.7 | 4.6.7 (2026-10-12) | [npm](https://www.npmjs.com/package/zod) |
| TypeScript | 7.0.2, with explicit `types` and `rootDir` | 7.0.2 (2026-07-08) | [npm](https://www.npmjs.com/package/typescript) |
| bun and `@types/bun` | 1.4.5 | 1.4.5 (2026-11-19) | [bun releases](https://github.com/oven-sh/bun/releases) |
| Node.js | 22, 24 and 26 LTS (`engines` `>=22`, dropping end-of-life 18 and 20) | 26.14.0 LTS (2026-11-30) | [nodejs.org](https://nodejs.org/en/about/previous-releases) |
| `@types/node` | 22.20.7, matching the oldest supported Node | 26.6.11 | [npm](https://www.npmjs.com/package/@types/node) |
| conventional-changelog | 8.1.3, replacing the deprecated `-cli` package | 8.1.3 | [npm](https://www.npmjs.com/package/conventional-changelog) |

Express leaves with the move to `@modelcontextprotocol/node`, and the deprecated MCP logging capability goes (the server logs to stderr). Once v3 is on `main`, where scheduled jobs run, Dependabot opens upgrade PRs and a weekly workflow fails on an advisory, a deprecated direct dependency or a newer stable MCP specification.

## Phases and launch

**Phase 1** lays the contracts down once so phase 2 builds on them: PR checks that replay recorded RPC fixtures, the dependency upgrades above, SDK v2 cherry-picked from PR #40 with its author credited, the viem registry with no fallback, per-chain RPC overrides with failover and redaction, the output contract above including onchain-text handling, and the move from 25 tools to the 3.0 names. It removes the six v2 signing tools, seven prompts, the logging capability and the startup line `bin/cli.js` prints to stdout, which corrupts stdio framing, and nothing on `v3` signs until phase 2 lands confirmation and caps together. `chains`, `read` and `source` are complete after phase 1; the other read tools land as thin versions of the v2 tools they replace, and `prepare` returns its handoff but may report that it did not simulate.

**Phase 2** deepens the 3.0 tools in the order users need them: `balances` with prices and multi-chain portfolios, `token`, `explain_tx` and `inspect`; then `prepare`, and `submit` and `sign` with the policy file and confirmation.

**Phase 3** is the launch: a migration guide from each v2 tool to its replacement and to the policy file (read-only configs need no change), a README built around install, per-client config and example prompts, the `.mcpb` bundle, and listings in the official MCP registry, Smithery, PulseMCP, Glama, mcp.so and Cursor's directory. README claims come from a new evaluation of user tasks (balances, explanations, sends) run against v2 and v3; the existing one covers contract analysis. The hosted endpoint, address history and advanced tools follow in 3.1.

**Releasing 3.0.0.** Publishing goes through the existing tag workflow: an admin tags a commit prepared by `bun run release:prepare`, and a prerelease version goes to npm's `next` dist-tag. That workflow only accepts tags on `main`'s mainline, so `v3`'s copy of it gains one allowance in phase 2: a `3.0.0-rc.N` version may be tagged on `v3`'s mainline and always publishes to `next`. Stable versions still need `main`, and the allowance is removed when `v3` merges. Each rc comes from a `release:prepare` PR into `v3`, and `latest` stays on 2.x for anyone not opting in. When phase 3 is done and a release candidate has been out for a week with no open release-blocking issue, `v3` merges into `main` and `v3.0.0` is tagged on that release PR's merge commit, publishing as `latest`. v2 has no planned release after that; a security fix, if one is needed, ships as a 2.x version under a `legacy` dist-tag (npm rejects semver-like tag names such as `2.x`) through the same kind of allowance.

**Breaking changes and migration.** Every PR that breaks v2 behavior uses a `!` commit type or a `BREAKING CHANGE:` footer, so the changelog collects the list without a separate document to keep in sync. The list as designed:

- v2's 25 tool names are replaced by the ten above, and three kept prompts are rewritten onto them while seven are removed;
- the six v2 signing tools are gone, and sending needs `EVM_MCP_ENABLE_SIGNING=1`, an `EVM_SIGNING_POLICY` file and a stdio client that can confirm;
- an unrecognised network is an error instead of mainnet, and chains viem has retired, such as Goerli and Holesky, are no longer listed;
- text content is a plain-language summary instead of JSON, data moves to `structuredContent`, and amounts are `{raw, decimals, formatted}` out and decimal strings in;
- errors carry a `code`, the `next` step and whether a retry may help;
- onchain text is sanitized and capped at 256 characters;
- HTTP is stateless with no sessions, and a non-loopback `MCP_HOST` stops the server at startup;
- Node 22 or later is required, and the logging capability is removed.

The migration guide, `docs/migrating-to-v3.md`, is drafted when phase 2 starts so release candidates carry it, and finished in phase 3 from that list. It has a row per v2 tool with the v3 call that replaces it and an example, the new environment variables, a starter policy file, and a client config before and after. The README and the 2.x README link to it.
