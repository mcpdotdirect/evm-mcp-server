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
| `inspect` | wallet, contract or delegated wallet, ENS both ways, proxy kind and implementation (Diamond facets too), verified or not, and for a contract who controls it, whether it was upgraded recently (five events shown at most) and what its timelock has queued (relevant pending operations first, then up to 20 others) | `resolve_ens_name`, `lookup_ens_address` |
| `read` | view calls by name or signature with the ABI fetched (per selector on Diamonds), through Multicall3 where the chain has it | `read_contract`, `multicall` |
| `source` | verified source and ABI from Etherscan V2, Sourcify's v2 API or Blockscout | `get_contract_abi` |
| `chains` | supported chains, head block, gas price, a block by number, and the signing address when signing is on (stdio only) | `get_chain_info`, `get_supported_networks`, `get_gas_price`, `get_latest_block`, `get_block`, `get_wallet_address` |
| `prepare` | a transfer, approval or call simulated at real fees, its effect, who controls each contract it calls or approves and what changed there recently, and the unsigned transaction | the preparation half of the four write tools |
| `submit` (opt-in) | send a prepared transaction once the human confirms, wait a bounded time and explain the receipt, or return the hash as pending | `transfer_native`, `transfer_erc20`, `approve_token_spending`, `write_contract` |
| `sign` (opt-in) | sign a decoded message or EIP-712 payload that policy allows and the human confirms | `sign_message`, `sign_typed_data` |

`bisect` (the first block where a view call's result changes, and the transactions there), `decode`, `storage` and `logs` follow in 3.1 as advanced tools; the live-deployment finder stays an internal script. Three v2 prompts stay as slash-command entry points for chat users (`analyze_wallet`, `diagnose_transaction` and `explore_contract`, rewritten onto the new tools) and the other seven are cut.

New capabilities, ranked by demand against effort:

| capability | demand signal | effort | release |
|---|---|---|---|
| every chain viem ships, plus a chains file | 12 backlog items, single-chain forks | small (phase 1) | 3.0 |
| your own RPC per chain | an Alchemy PR, a QuickNode fork | small (phase 1) | 3.0 |
| safe sending with confirmation and spend caps | BNB's preview flow, AgentKit's stated gap, #43 | medium | 3.1 |
| portfolio across chains with prices | Alchemy, thirdweb, GOAT | medium | 3.0 |
| plain-language transaction explanations | v2's most involved prompt, competitors | medium | 3.0 |
| gas estimates with USD cost | v2's gas tool, every send | small | 3.0 |
| transaction history for an address | competitors | medium, needs an explorer key | 3.1 |
| hosted read-only endpoint | Alchemy and thirdweb are hosted, #31 | medium plus running cost | 3.1 |
| batched calls (EIP-5792 `wallet_sendCalls`) and contract deploys from bytecode or a Foundry artifact | users deploying through the server; 3.0 prepares one call at a time | medium | 3.2 |
| swap and bridge quotes | thirdweb, GOAT | large, with liability | 3.2 at the earliest, quotes before execution |

Prices come from DefiLlama's keyless coins API, batched and cached; a price below DefiLlama's 0.8 confidence score, or none at all, is reported as missing. Without keys, `balances` checks curated token lists for the 15 busiest chains, plus Blockscout's keyless API where an instance exists. An Etherscan key adds tokens from the address's transfer history (`tokentx`), on the chains its free plan covers, which exclude Base, BNB Chain, OP, Avalanche, Gnosis and HyperEVM. Each result names its method, says when the list may be incomplete, and returns the chains that answered when others time out.

## Sending safely

Sending returns in 3.1 because users rely on it; 3.0 ships `prepare` only. Every rule below lives in `src/core`, so no adapter can skip it.

`prepare` needs no key and is the default. It simulates at the target block's real fees, refuses gas price 0, and hands the transaction off four ways: an EIP-681 link a wallet opens, a Safe Transaction Builder batch file, a `cast send` command and the raw fields. Coverage depends on the endpoint. `eth_simulateV1` with `traceTransfers` returns every log plus native transfers but no inner call tree; `debug_traceCall` with the call tracer returns the call tree, delegatecalls included, and its logs; neither shows a storage write that emits no event. Logs are decoded for transfers, `Approval` and `ApprovalForAll`, calls are named by selector (`upgradeTo`, `transferOwnership`, Safe owner and module changes), and an unlimited approval or `setApprovalForAll` is flagged first. It also runs the [control checks](#control-checks-and-a-preflight-hook) and ranks their flags after those. With neither method, `prepare` says the transaction was not simulated.

`submit` sends only a transaction whose every effect is classified. With `eth_simulateV1` alone, that covers direct native and ERC-20 transfers and approvals; any other contract call needs `debug_traceCall`. A selector counts as known when the verified ABI of the called contract, or of its implementation, resolves it; an unknown selector anywhere in the call tree refuses. A delegatecall is allowed only from a listed contract to its current implementation (EIP-1967 including beacons, EIP-1822, EIP-1167 clones, Safe singletons and Diamond facets), which the confirmation shows with its verification status. It re-simulates before sending and refuses if the effect changed or could not be simulated. State can still change before inclusion, and the caps bound that.

`submit` and `sign` exist only in the MCP server over stdio. HTTP is excluded, and so is the CLI, where an agent with a shell can drive a pseudo-terminal and answer its own prompt. They register only when a signer is configured (see [Wallet access](#wallet-access)), which also decides where the key lives and which policy preset applies. Under the `strict` preset or a policy file, the policy fails closed:

- destinations come from an allowlist;
- every asset, native currency included, needs a cap per transaction and per rolling 24 hours in its own units, never USD, so a missing price cannot open it;
- fees come from the chain, an agent cannot raise them past twice the current estimate, and the maximum fee (`gas` times `maxFeePerGas`) counts against the native cap;
- approvals, EIP-2612 permits and every Permit2 grant (`PermitSingle`, `PermitBatch`, `PermitTransferFrom`, `PermitBatchTransferFrom`) count against the caps and go only to listed spenders, so an unlimited approval or `setApprovalForAll` refuses;
- caps apply to the simulated effect of every call, so an allowlisted contract that would move an uncapped asset is refused;
- typed data needs a listed verifying contract and chain id;
- `personal_sign` is off unless the policy turns it on, optionally limited to listed sign-in domains.

The file also holds the settings for the [control checks and the preflight hook](#control-checks-and-a-preflight-hook).

Spending is recorded as timestamped entries in a local ledger file that parallel servers share, and the rolling window sums them. A send takes the lock, debits the ledger, releases the lock and only then broadcasts. The debit comes back, under the lock again, only when the node explicitly rejects the transaction; a timeout or an unclear reply counts as accepted. `sign` debits a permit before returning the signature and never refunds it. The lock records its process id and expires, so a crashed server cannot wedge it. Deleting the ledger resets the window. The policy stops a prompt-injected agent only if that agent cannot write the policy or ledger and cannot read the client config holding the key; the README says to keep them outside any agent's file access and fund the key with no more than the caps.

Confirmation uses MCP's multi round-trip pattern for both `submit` and `sign`. Before asking, the tool checks that the client declared form elicitation, since the SDK otherwise fails the call with `-32021` and the handoff would be lost. A client without it, a human who declines or cancels, and a reply with no form all get a refusal carrying `prepare`'s handoff, so the human can sign in their own wallet. Otherwise the tool returns `input_required` with a form showing the effect, highest-risk item first and short enough not to be truncated, and a single-use code the human types back. The request state is HMAC-sealed, bound to that operation, single-use and valid for five minutes (PR #40's codec). Its digest is extended beyond #40's tool name and arguments to the first round's effect, resolved addresses and fee bounds, so the second round can tell whether anything changed. A preflight command runs before the form and again with the re-simulation in the second round. The sealed state also carries the control flags and the command's decision (not its reason) the human saw, and a second round whose own are stricter refuses and asks again. Its key and nonces live in the process, which fits stdio. For 2025-11-25 clients the SDK's internal legacy shim (`LegacyInputRequiredShim` in `@modelcontextprotocol/server` 2.4.0, not exported) sends the same form as `elicitation/create`. A client that auto-accepts forms defeats this step, which is why the `standard` preset still enforces caps and risk stops. Claude Code and VS Code's Copilot document form elicitation; Claude Desktop, Cursor and Windsurf are tested in phase 2 and the README lists the result. Once broadcast, a receipt wait that times out returns success with the hash and a pending status, never an error an agent might answer by sending again.

`sign` decodes every payload and refuses unlisted domains, domains without a chain id, Seaport orders, `SafeTx` payloads, `personal_sign` unless the policy enables it and always for a 32-byte hash, EIP-7702 authorizations, and Permit or Permit2 grants above a cap or to an unlisted spender.

The six v2 signing tools, which act without confirmation, leave the `v3` branch in phase 1. v2 users keep them on `main` until `3.0.0` is released.

## Wallet access

v2 asks for a raw private key in the client config, and today's agent incidents show why that is the weakest place for one. In May 2026 a reply crafted for an agent made Bankr's trading bot move between $150,000 and $200,000 (reports differ) from a wallet tied to an AI assistant on X, without any key leaking ([Cointelegraph](https://cointelegraph.com/news/grok-bankr-wallet-free-nft-prompt-injection)); a measurement of paid and free LLM API routers found some injecting tool calls, and one drained a test key ([arXiv 2604.08407](https://arxiv.org/abs/2604.08407)); and once an EOA signs an EIP-7702 authorization to a sweeper contract, every later deposit is swept ([arXiv 2512.12174](https://arxiv.org/abs/2512.12174)). Current practice gives three answers: keep the key where the agent cannot read it, enforce limits outside the model, and put a human or an onchain rule in front of anything unusual.

v3 follows that while leaving every safeguard as the user's choice. Before any signer is configured the server is prepare-only, since signing needs a key anyway. Once a user configures one, they pick where the key lives and how much the server checks, from documented presets down to a plain `off` that signs whatever the agent asks. Nobody is pushed onto a hosted service or a smart account.

### What the field ships

**Keys the agent never holds.** Hosted wallet services keep keys in enclaves and check every request against a policy before signing: Coinbase's server wallets and Agentic Wallets with per-session and per-transaction caps ([CDP Wallets](https://www.coinbase.com/developer-platform/discover/launches/cdp-wallets-launch), [Agentic Wallets](https://www.coinbase.com/developer-platform/discover/launches/agentic-wallets)), Turnkey with default-deny policies where DENY beats ALLOW and agents must not be root users ([Turnkey agentic wallets](https://docs.turnkey.com/features/policies/delegated-access/agentic-wallets)), Privy with recipient, contract, calldata and rolling 24-hour caps ([Privy policies](https://docs.privy.io/controls/policies/overview)), and Lit's Vincent with user-owned policies run in Lit Actions ([Vincent](https://github.com/LIT-Protocol/Vincent)). Self-hosted, Web3Signer serves `eth_signTransaction` for keys held in AWS KMS, Azure Key Vault or HashiCorp Vault ([Web3Signer with AWS KMS](https://docs.web3signer.consensys.io/how-to/store-keys/vaults/aws/kms-execution-layer)), and geth's Clef does the same for local keystores with JavaScript rules files ([Clef rules](https://geth.ethereum.org/docs/tools/clef/rules)). A hardware wallet adds a physical button.

**Scoped onchain permissions.** A smart account can give the agent its own key and let a contract bound it, so even a stolen agent key or a compromised host loses at most the grant. Safe's Allowance Module gives a delegate per-token budgets that reset ([Safe agent with a spending limit](https://docs.safe.global/home/ai-agent-quickstarts/agent-with-spending-limit)), and the Zodiac Roles Modifier scopes targets, selectors and parameters ([Roles Modifier](https://github.com/gnosisguild/zodiac-modifier-roles)). ERC-7579 accounts install session validators with spending-limit, target and expiry policies ([Smart Sessions](https://github.com/erc7579/smartsessions), [ERC-7579](https://eips.ethereum.org/EIPS/eip-7579)) on top of ERC-4337 ([ERC-4337](https://eips.ethereum.org/EIPS/eip-4337)), and EIP-7702 lets an existing EOA run that account code ([EIP-7702](https://eips.ethereum.org/EIPS/eip-7702)). ERC-4337 and EIP-7702 are final, while ERC-7579 and ERC-7715, the wallet request for such a grant (`wallet_requestExecutionPermissions`), are drafts; MetaMask ships ERC-7715 today ([ERC-7715](https://eips.ethereum.org/EIPS/eip-7715), [MetaMask Advanced Permissions](https://docs.metamask.io/smart-accounts-kit/concepts/advanced-permissions/)).

**Human in the loop.** MCP form elicitation asks the user inside the client, and URL elicitation sends them out of band to a page the server names; the spec reserves the URL mode for sensitive steps and says form mode must not collect secrets ([MCP elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)). EIP-681 links and WalletConnect hand the transaction to the user's own wallet ([EIP-681](https://eips.ethereum.org/EIPS/eip-681)). MetaMask's Agent Wallet simulates and threat-scans every transaction and holds flagged ones for approval ([Agent Wallet](https://docs.metamask.io/agent-wallet)).

### One signer interface

A signer is a viem account behind a small interface: `address()`, `signTransaction(tx)`, `signTypedData(data)` and `signMessage(message)`, the last two optional so `sign` refuses cleanly on a backend without them, and `describe()` for the `chains` tool and the confirmation form. `submit` and `sign` call it only after policy and confirmation pass, so every backend gets the same checks. The `safe` and `session` backends do not sign the prepared call itself but wrap it (`execTransactionWithRole`, an allowance transfer, a user operation for a bundler), so in 3.2 the interface gains an `execute(prepared)` step and the policy and simulation run on the inner call before it is wrapped. Signing is opt-in: `EVM_SIGNER` picks the backend, and a key in the environment does nothing until it is set:

| `EVM_SIGNER` | where the key lives | ships |
|---|---|---|
| unset | nowhere: `prepare` only, the default | 3.0 |
| `keystore` | an encrypted Web3 Secret Storage file, the format geth and `cast wallet import` write, with its password in the OS keychain (macOS Keychain, Secret Service, Windows Credential Manager, through an optional prebuilt native dependency) or, weaker, a password file | 3.1 |
| `env` | `EVM_PRIVATE_KEY` or `EVM_MNEMONIC` in the client config, as in v2 | 3.1 |
| `remote` | a remote signer at `EVM_SIGNER_URL`: Web3Signer's `eth_sign*` methods (local, KMS or Vault keys) or Clef's `account_sign*` API, two small adapters | 3.1 |
| `ledger` | a Ledger device over USB, whose screen is a second confirmation | 3.2 |
| `safe` | an agent key that is a Safe Allowance Module delegate or holds a Roles Modifier role, so the Safe enforces the caps onchain | 3.2 |
| `session` | an ERC-7579 session key on a smart account or a 7702-delegated EOA, granted through ERC-7715 once it is final | 3.3 |
| `adapter:<package>` | a hosted wallet service through an adapter package the user installs, which keeps the provider's SDK out of the core | interface in 3.2, adapters as they come |

`evm-cli wallet` creates and imports keystores, stores the password in the keychain and prints the client config. The server never takes a key, password or mnemonic through a tool or an elicitation form. The `session` backend generates its key locally with the keystore backend, so the agent key stays out of the client config there too.

### Policy presets

`EVM_SIGNING_POLICY` takes a preset or a path to a policy file; a configured signer without it gets `standard`. The policy file fields are the ones listed under [Sending safely](#sending-safely), and a file can start from a preset and override fields.

- **`strict`**: destination allowlist and per-asset caps required, every simulated effect classified, every risk flag from `prepare` a hard stop, the control flags and a preflight command's warning included, confirmation on every send and signature. A client without form elicitation gets the handoff instead.
- **`standard`**: any destination, but every asset the simulation shows moving, native currency included, needs a cap per transaction and per 24 hours, set in `EVM_SIGNING_CAPS` (for example `ETH:0.05/0.2,USDC:100/500`) or a policy file, and an uncapped asset refuses; simulation must succeed; `prepare`'s high-risk flags refuse (unlimited approvals, `setApprovalForAll`, ownership, upgrade and Safe module changes, EIP-7702 authorizations, Permit2 grants above the cap); the control flags and a preflight command's warning show in the confirmation form without refusing; confirmation on each send, with the handoff for a client without form elicitation. `sign` applies the refusals under [Sending safely](#sending-safely) that need no allowlist (Seaport, `SafeTx`, raw hashes, EIP-7702 authorizations, permits above a cap) and confirms every signature. `EVM_SIGNING_CONFIRM=never` turns confirmation off for an unattended agent that relies on caps alone, and such an agent sets the control flags and a preflight command's warning to stop in a policy file, since no one reads a warning.
- **`off`**: no allowlist, caps, simulation, risk stops or confirmation. The server signs what the agent asks and still redacts secrets. It is one explicit setting, logs a warning to stderr at startup, and `chains` reports it so the agent and user can see it. A preflight command named in a file that starts from `off` still runs.

Remote and hosted signers can run their own rules on top (Clef rules, a provider's policy engine), and onchain backends enforce theirs whatever the server is told. The README sets out the trade-off plainly: the server's policy protects against a misled agent, while only a key held elsewhere or an onchain limit protects against a compromised host.

### Approvals

Confirmation keeps the form-elicitation flow under [Sending safely](#sending-safely). When the user would rather sign in their own wallet, or the client has no form elicitation, the refusal carries `prepare`'s handoff (EIP-681 link, Safe batch, `cast` command), which the user opens in their own wallet. A hardware wallet's screen counts as a second confirmation, never as a replacement for the policy.

### Threat model

**Prompt injection** is the main risk: onchain text, web pages and tool results can steer the agent. The server treats every tool call as untrusted and enforces the policy and confirmation itself, never trusting what the agent says a transaction does. Under `off` this protection is gone by the user's choice.

**Log and prompt leakage.** Keys never appear in tool results, errors or logs, the redaction under [How every result reads](#how-every-result-reads) covers every secret variable, and `keystore`, `remote` and onchain backends keep the key out of the client config that agents with file access can read. That protects against an agent that can read files, not one with a shell, which can query the keychain; a keystore password file is as exposed as a plaintext key.

**A compromised host** can read the keystore and its password, edit the policy file and ledger, and forge confirmations. Only `remote` with a signer that enforces its own rules, a hosted service, or the `safe` and `session` backends bound the loss there, which is why the README recommends them for unattended agents and recommends funding any local key with no more than its caps.

**A hostile adapter.** An `adapter:` package runs in the server process next to every secret, so it is trusted code: the server loads only an exact name and pinned version from the user's own config, never one an agent or tool argument names.

**Malicious delegation.** `sign` refuses EIP-7702 authorizations under every preset but `off`, and `inspect` reports when a wallet is already delegated and to what.

**Contracts that mislead the checks.** The [control checks](#control-checks-and-a-preflight-hook) read what contracts say about themselves. One built to mislead can answer like a timelock with a long delay and run changes at once, or never emit the events the checks read. The Safe class is anchored to known deployments (a proxy whose singleton `submit` recognises, answering `getThreshold()` and `getOwners()`), but the timelock class goes by interface (OpenZeppelin's `getMinDelay()` and role constants, Compound's `delay()` and `GRACE_PERIOD()`), so the summary words it as what the contract reports ("a minimum delay of 2 days") and an unrecognised controller is flagged with its address for the agent to `inspect`, never guessed. A flag names the controller, not its powers, which depend on the contract. Roles (AccessControl) are not read, so a contract run by roles reads as "no admin or owner found", never as uncontrolled. The checks make an unnoticed weak setup less likely and do not prove a contract safe; under `strict`, the allowlist is the stronger answer.

**A hostile or slow preflight command.** The [command](#an-opt-in-preflight-hook) is trusted code the user chose, like an adapter, and it runs with their rights, so the design limits what it can do to a send, not to the machine. It sees the four transaction fields, with calldata on standard input and never in arguments, and none of the server's secrets. A command that always allows weakens nothing, and one that always blocks denies service but spends nothing. A command that hangs is killed with its process group at its timeout, and since it never runs under the ledger lock it cannot wedge other servers' sends; one runs at a time. Its reason is outside text, so it is cleaned like onchain text and shown labelled as the hook's, and an `allow`'s reason is logged, never shown, so a command cannot lend a send credibility; its standard error is redacted like any log line. The server cannot see what a command does with the transaction, including forwarding it to a service, which the README says is the user's to know, and cannot vouch for one fetched at run time (`npx` without a pinned version), which the README says to avoid. A compromised host can edit the policy file and drop the hook, as it can drop any rule.

### Migration

A v2 user with `EVM_PRIVATE_KEY` set starts in prepare-only mode, since a key alone no longer enables signing, and the server prints a one-line stderr notice with both ways forward: add `EVM_SIGNER=env` to keep the key where it is, or run `evm-cli wallet import`, which moves the key into a keystore, stores the password in the keychain and prints the new client config. Either way `standard` applies unless they choose otherwise. Nothing forces the move to a keystore. The migration guide shows the before and after config for each backend.

## Control checks and a preflight hook

The server checks what is readable onchain at the pinned block, the one block every read of a result uses, through the RPC endpoints it already reads. Outside data, such as scam lists, comes from an opt-in local command that runs before `submit` signs (#43).

`inspect` runs the checks on a contract. `prepare` runs them on each contract the transaction calls or hands a permission to (`to`, an approval's spender, a `setApprovalForAll` operator), at most four. Contracts deeper in a simulated call tree are left to `inspect`, and `submit` recomputes the checks at its own block.

| check | reads | flag | `strict` | `standard` | requests |
|---|---|---|---|---|---|
| queued changes | per timelock, `CallScheduled` (OpenZeppelin, 90 days) or `QueueTransaction` (Compound, 44 days) logs over a window the result states, then state at the pinned block for what is still pending and when it is ready; relevant means it targets the contract or a controller on its path, or its calldata names the contract | queued change, for a relevant operation only | stop | show | about 2 per timelock |
| upgraded recently | `Upgraded`, `BeaconUpgraded` and `AdminChanged` logs (a Diamond's `DiamondCut`) of a proxy and its beacon over the 30 days before the pinned block; a new proxy counts as changed, an ERC-1167 clone as not upgradeable | upgraded recently | stop | show | about 5 |
| who controls it | the ERC-1967 admin slot and `owner()` on the contract and its beacon: a key (no code, or an EIP-7702 delegation), a Safe (m of n, modules counted), a timelock (its minimum delay) or unknown, one hop further for a controller with its own `owner()`, at most four addresses; a zero owner reads as renounced, and roles are not read | weak control: a key, a Safe with threshold 1, a timelock delay under a day, or an unknown controller; the text says which | stop | show | 2 to 8 |
| any limit hit | over four contracts, over 20 relevant operations on a timelock, the request ceiling, log ranges the budget cannot cover | not fully checked, with the days or contracts covered, never "none found" | stop | show | none |
| preflight hook | the command's answer | its warning, ranked last | stop, `on_error: warn` too | show, or log only with `EVM_SIGNING_CONFIRM=never` | one process |

`prepare` ranks the flags after its high-risk flags, in table order. `standard` shows three at most plus the hook's warning and a count of the rest, and refuses on none. A policy file sets each flag and the hook's warning to `stop` or `warn`.

Each contract's checks share a ceiling of 50 requests, about 5 to 15 in practice, spent on upgrades first, then control, then queued changes, so a `prepare` spends at most 200. Every request is made at the pinned block, the log window comes from its timestamp rather than the clock, and history comes from logs and headers, not old state, so fixtures replay exactly. `strict` stopping on "not fully checked" needs an RPC that allows wide log ranges (the README lists which).

### An opt-in preflight hook

The policy file can name one `command`, an argument list run without a shell, with `PATH` and the variables the file names as its environment. Without it nothing runs. For a `submit` the server's own checks would allow, the server writes `{chain_id, to, data, value}` to its standard input (`value` a decimal wei string) and reads back a `decision` of `allow`, `warn` or `block` with a `reason`. There is no `url` mode: a service sits behind a command the user picked.

`on_error` (`warn` or `block`) is required and covers a command that fails to start, exits non-zero, passes its 10 second timeout (up to 30 if the file says so), prints over 64 KiB or prints anything but the answer. The hook can only make a send stricter: `allow` lifts no refusal, `warn` adds a flag, `block` refuses. It runs for `submit` only.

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

**Phase 1** lays the contracts down once so phase 2 builds on them: PR checks that replay recorded RPC fixtures, the dependency upgrades above, SDK v2 cherry-picked from PR #40 with its author credited, the viem registry with no fallback, per-chain RPC overrides with failover and redaction, the output contract above including onchain-text handling, and the move from 25 tools to the 3.0 names. It removes the six v2 signing tools, seven prompts, the logging capability and the startup line `bin/cli.js` prints to stdout, which corrupts stdio framing, and nothing on `v3` signs until 3.1 lands confirmation and caps together. `chains`, `read` and `source` are complete after phase 1; the other read tools land as thin versions of the v2 tools they replace, and `prepare` returns its handoff but may report that it did not simulate.

**Phase 2** deepens the 3.0 tools in the order users need them: `balances` with prices and multi-chain portfolios, `token`, `explain_tx` and `inspect`, which gains the [control checks](#control-checks-and-a-preflight-hook); then `prepare`, which runs them too. `submit` and `sign` with the signer interface, the `keystore`, `env` and `remote` backends, `evm-cli wallet`, the policy presets and confirmation come in 3.1, and the preflight hook last, once `submit` is in. Recorded fixtures cover an upgraded proxy, a Safe owner, a timelock with and without a queued operation of each kind, and a range refusal.

**Phase 3** is the launch: a migration guide from each v2 tool to its replacement and to the policy file (read-only configs need no change), a README built around install, per-client config and example prompts, the `.mcpb` bundle, and listings in the official MCP registry, Smithery, PulseMCP, Glama, mcp.so and Cursor's directory. README claims come from a new evaluation of user tasks (balances, explanations, sends) run against v2 and v3; the existing one covers contract analysis. The hosted endpoint, address history and advanced tools follow in 3.1.

**Releasing 3.0.0.** Publishing goes through the existing tag workflow: an admin tags a commit prepared by `bun run release:prepare`, and a prerelease version goes to npm's `next` dist-tag. That workflow only accepts tags on `main`'s mainline, so `v3`'s copy of it gains one allowance in phase 2: a `3.0.0-rc.N` version may be tagged on `v3`'s mainline and always publishes to `next`. Stable versions still need `main`, and the allowance is removed when `v3` merges. Each rc comes from a `release:prepare` PR into `v3`, and `latest` stays on 2.x for anyone not opting in. When phase 3 is done and a release candidate has been out for a week with no open release-blocking issue, `v3` merges into `main` and `v3.0.0` is tagged on that release PR's merge commit, publishing as `latest`. v2 has no planned release after that; a security fix, if one is needed, ships as a 2.x version under a `legacy` dist-tag (npm rejects semver-like tag names such as `2.x`) through the same kind of allowance.

**Breaking changes and migration.** Every PR that breaks v2 behavior uses a `!` commit type or a `BREAKING CHANGE:` footer, so the changelog collects the list without a separate document to keep in sync. The list as designed:

- v2's 25 tool names are replaced by the ten above, and three kept prompts are rewritten onto them while seven are removed;
- the six v2 signing tools are gone, and sending needs `EVM_SIGNER` set over stdio (a key in the environment alone no longer signs), with the `standard` preset, per-asset caps and confirmation unless the user picks another;
- an unrecognised network is an error instead of mainnet, and chains viem has retired, such as Goerli and Holesky, are no longer listed;
- text content is a plain-language summary instead of JSON, data moves to `structuredContent`, and amounts are `{raw, decimals, formatted}` out and decimal strings in;
- errors carry a `code`, the `next` step and whether a retry may help;
- onchain text is sanitized and capped at 256 characters;
- HTTP is stateless with no sessions, and a non-loopback `MCP_HOST` stops the server at startup;
- Node 22 or later is required, and the logging capability is removed.

The migration guide, `docs/migrating-to-v3.md`, is drafted when phase 2 starts so release candidates carry it, and finished in phase 3 from that list. It has a row per v2 tool with the v3 call that replaces it and an example, the new environment variables, a starter policy file, and a client config before and after. The README and the 2.x README link to it.
