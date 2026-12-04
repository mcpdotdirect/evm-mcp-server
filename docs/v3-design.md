# evm-mcp-server v3 design

v3 keeps what v2 is, one MCP server that lets any agent or chat app read and act on EVM chains, and makes it safer, current and more useful to the people who already run it. It ships as `3.0.0-beta` from the `v3` branch, then `3.0.0`. It draws on our security audit of v2, the backlog, and a look at who uses v2 and its competitors.

## Who it's for and what they do

v2 has 381 stars and 103 forks. Its npm downloads peaked at 837 in July 2026 and were 384 in November. Comparable packages sit in the same range: `@alchemy/mcp-server` at 2,332 a month, `@bnb-chain/mcp` at 930, AgentKit's MCP extension at 880.

Two groups use it. **Chat-app users** add it to Claude Desktop, Claude Code, Cursor or VS Code and ask plain questions: what does this wallet hold, what happened in this transaction, what does this contract return, who is `vitalik.eth`, send 50 USDC to this address. ChatGPT and claude.ai can only add remote servers, so today they cannot use v2 at all. **Developers wiring agents** fork it for one chain (Sei, Flow, Swan, Lumia) or to plug in their own RPC provider (an Alchemy PR, a QuickNode fork). The backlog says the same thing: twelve issues and PRs ask for more chains, four for mnemonic and key handling, three fix the HTTP transport, one adds an RPC provider and one proposes a check before anything is broadcast.

Competitors show what users reach for beyond raw reads. Alchemy (hosted, OAuth, over 160 tools) offers multi-chain portfolios, prices and simulation, tied to its own nodes. thirdweb (hosted, secret key) adds wallets, swaps and bridges. BNB Chain's server previews a transfer and needs a confirmation token before sending, while Coinbase AgentKit states that it does not gate transfers behind human approval or enforce spend caps. GOAT, which carried swap and price plugins, is archived. None of them is a neutral server that works with no keys, covers every chain viem ships, explains results in plain language and makes sending safe, which is what v3 aims to be.

Our own evaluations of agents on contract-analysis tasks add two lessons: checks enforced in code hold where written instructions do not, and two lookups agents get wrong (the live contract behind a role, the block where a value changed) are worth a tool each, as advanced tools.

## An MCP server first

The MCP server is the product. The core library and CLI are how it is built and tested, and the CLI is a bonus for agents with a shell. Install stays one command, `npx -y @mcpdotdirect/evm-mcp-server` (or `bunx`), with no keys required. The README gives copy-paste config for Claude Desktop, Claude Code (`claude mcp add`), Cursor, VS Code and Windsurf, and a Claude Desktop extension bundle makes it one click there. Existing v2 configs keep working.

The repo is a bun workspace: `packages/core` holds every tool as a function with Zod schemas, `packages/mcp` registers them on MCP TypeScript SDK v2 over stdio and over HTTP on localhost with #45's Host and Origin guard, and `packages/cli` wraps the same functions.

**A hosted read-only endpoint** would reach ChatGPT and claude.ai users, who can only add remote servers. It would serve the read tools anonymously over stateless HTTP and rate-limit per client. It holds no wallet: `prepare` works there, while `submit` and `sign` never exist on any remote transport. Compute is small (a container or worker, roughly $5 to $20 a month). The real cost is RPC and explorer capacity, since shared public endpoints throttle a busy server: assuming a few hundred thousand RPC requests a month, a paid multi-chain RPC plan and an explorer key bring an estimated $60 to $250 a month, plus time to watch for abuse of that shared key. These are estimates to confirm against current price sheets. It belongs in **3.1**: 3.0 has to prove the stateless transport, caching and rate limits first, and ships self-host instructions meanwhile.

## What v3 does better

Every v2 capability gets a better path. These ten tools are the 3.0 set, and they answer the questions chat users ask in a few lines of plain language with structured data behind them.

| v3 tool | what a user gets | replaces from v2 | release |
|---|---|---|---|
| `balances` | what an address holds on one chain or several: native and ERC-20 balances with token metadata and USD value where a price exists, allowances, NFTs with owner and metadata | `get_balance`, `get_token_balance`, `get_allowance`, `get_nft_info`, `get_erc1155_balance` | 3.0 |
| `token` | a token's name, symbol, decimals, supply, price and verification | new | 3.0 |
| `explain_tx` | what a transaction did in plain words: who called what, tokens moved, fee in native and USD, why it reverted; can wait for a pending one | `get_transaction`, `get_transaction_receipt`, `wait_for_transaction` | 3.0 |
| `inspect` | what an address is: wallet, contract or delegated wallet, ENS name both ways, proxy and implementation, verified or not | `resolve_ens_name`, `lookup_ens_address` | 3.0 |
| `read` | view calls by name or signature, batched, ABI fetched automatically | `read_contract`, `multicall` | 3.0 |
| `source` | verified source and ABI from Etherscan, Sourcify or Blockscout | `get_contract_abi` | 3.0 |
| `chains` | supported chains, head block, gas price, a block by number, the configured signer address when signing is on | `get_chain_info`, `get_supported_networks`, `get_gas_price`, `get_latest_block`, `get_block`, `get_wallet_address` | 3.0 |
| `prepare` | a transfer, approval or contract call as an unsigned transaction with gas estimate, simulation and plain-language effect | the preparation half of the four write tools | 3.0 |
| `submit` (opt-in) | send a prepared transaction after the human confirms it | `transfer_native`, `transfer_erc20`, `approve_token_spending`, `write_contract` | 3.0 |
| `sign` (opt-in) | sign a message or EIP-712 payload after it is decoded and confirmed | `sign_message`, `sign_typed_data` | 3.0 |

Advanced tools sit behind that set. `simulate` (a call at real fees with a trace summary) and `decode` (calldata, errors and logs, offline) ship in 3.0 because `prepare` and `explain_tx` are built on them. `storage`, `logs` (event scans that split ranges and report gaps), `find_live` and `bisect` follow in 3.1. The ten v2 prompts are cut; `explain_tx` does what `diagnose_transaction` asked the model to do.

New capabilities, ranked by demand against effort:

| capability | demand signal | effort | release |
|---|---|---|---|
| every chain viem ships, plus a chains file | 12 backlog items, single-chain forks | small (phase 1) | 3.0 |
| your own RPC per chain (`EVM_RPC_<chainId>`) | an Alchemy PR, a QuickNode fork | small (phase 1) | 3.0 |
| safe sending with confirmation and spend caps | BNB's preview flow, AgentKit's stated gap, a pre-broadcast check proposal (#43) | medium | 3.0 |
| portfolio across chains with prices | Alchemy, thirdweb, GOAT | medium | 3.0 |
| plain-language transaction explanations | v2's most involved prompt, competitors | medium | 3.0 |
| gas estimates with USD cost | v2's gas tool, every send | small | 3.0 |
| hosted read-only endpoint | Alchemy and thirdweb are hosted; a third party lists a hosted deployment (#31) | medium plus running cost | 3.1 |
| transaction history for an address | competitors | medium, needs an explorer key | 3.1 |
| swap and bridge quotes | thirdweb, GOAT | large, with liability | 3.2 at the earliest, quotes before execution |

Prices come from a keyless source (DefiLlama's coins API) and are marked missing when absent. Without keys, `balances` checks a token list for each chain through Multicall3; with an Etherscan key it discovers every token the address has touched.

## Sending safely

Sending tokens stays in 3.0 because it is a core use. `prepare` needs no key and is the default: its unsigned transaction works in any wallet, a Safe or `cast send`. It simulates at the target block's real fees, refuses gas price 0, and states the effect in exact units, including approvals that change.

`submit` and `sign` register only with `EVM_MCP_ENABLE_SIGNING=1`, never over HTTP, and read the key only where they sign. Each needs a human confirmation through MCP elicitation: the client shows the decoded effect and the human types a single-use code bound to that exact operation. A client without elicitation is refused, and so is a transaction that no longer simulates the same way. Spend caps per transaction and per day, and an optional destination allowlist, are config that core enforces. `sign` refuses unbounded Permit and Permit2 grants, `personal_sign` of a 32-byte hash and EIP-7702 authorizations unless config allows them. A client that auto-accepts elicitations still defeats the confirmation, which is why `prepare` is the default and the caps exist.

## How every result reads

A few lines of summary come first, with the full object as MCP `structuredContent`. Lists stop at 10 items and end with a `more` cursor that re-runs the same query at the same block, so nothing is stored. Each result names its chain, block number and hash and sources, so it can be checked or replayed. Token names, ENS records, revert strings and other onchain text are attacker-controlled, so they are quoted, stripped of control characters, capped and labelled as data, including inside confirmations. Errors carry a `code`, a message and the `next` step. An unknown chain is an error, never a silent switch to mainnet. The operator owns the RPC: `EVM_RPC_<chainId>` sets a chain's endpoints with failover, and viem's public default, used otherwise, is labelled `public`. Tools take chain ids, never URLs, endpoints appear only by label (`EVM_RPC_8453#1`), and a redaction pass scrubs configured URLs, private keys and mnemonics from every error, so none of them reaches the model.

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

Dependabot opens weekly update PRs against `v3`, and a weekly workflow runs `bun audit` and fails on outdated or deprecated direct dependencies or a newer stable MCP specification. Both run from the default branch, so they take effect once v3 is merged to `main`.

## Phases and launch

**Phase 1** modernizes without changing what users can do: PR checks that replay recorded RPC fixtures, the workspace, SDK v2 (cherry-picked from PR #40 with its author credited), the viem registry with no fallback, per-chain RPC overrides with failover and redaction, and the move from 25 tools to the ten above. `chains`, `read` and `source` are complete after phase 1; the others land as thin versions of the v2 tools they replace.

**Phase 2** deepens the 3.0 tools in the order users need them: `balances` with prices and multi-chain portfolios, `token`, `explain_tx` and `inspect`; then `simulate`, `decode`, `prepare`, `submit` and `sign` with elicitation and caps.

**Phase 3** is the launch. A migration guide maps each v2 tool to its v3 replacement and confirms that configs need no change. The README is rewritten around install, per-client config and example prompts. The server goes into the official MCP registry and the directories users browse (Smithery, PulseMCP, Glama, mcp.so, Cursor's), and existing listings are updated. Claims in the README come only from measurement: our agent evaluation is rerun on user tasks (balances, explanations, sends) with and without v3, and the README reports wrong answers and cost as measured. `3.0.0-beta` goes out first, then `3.0.0`. The hosted endpoint, address history and the remaining advanced tools follow in 3.1.
