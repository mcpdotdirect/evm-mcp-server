# evm-mcp-server v3 design

v3 is one MCP server that lets any agent or chat app read EVM chains, prepare transactions and, when its owner sets it up to, sign a small set of them. This document describes the design as of 3.1.1 and the reasons behind it. What is planned but not in 3.1.1 is in [Planned](#planned), and nowhere else. The [developer reference](reference.md) has every setting and the exact behavior; [ux.md](ux.md) has the design of the plain-language output.

## Who it's for

**Chat-app users** add it to an MCP client and ask plain questions: what does this wallet hold, what happened in this transaction, what does this contract return, who is `vitalik.eth`, send 50 USDC to this address. **Developers wiring agents** point it at their own chain or RPC provider, call it from a shell, or import its tools as a library.

## An MCP server first

The MCP server is the product. Install is one command, `npx -y @mcpdotdirect/evm-mcp-server`, with no keys required.

It is one npm package with internal modules. `src/core` holds every read tool and `prepare` as functions with Zod schemas and transport-neutral hints (read-only, destructive, idempotent), `src/mcp` registers them and adds `submit`, `src/signing` holds the signers, the policy, the spend ledger and the preflight command, and `src/cli` wraps the core functions for agents with a shell. The package exports `./core` for library users and ships two binaries, `evm-mcp-server` and `evm-cli`.

The server speaks MCP 2026-07-28 and still serves 2025-11-25 clients. The optional HTTP transport is stateless, as 2026-07-28 requires. It has no authentication, so it serves local clients only: it validates Host and Origin on every request, exits at startup if `MCP_HOST` or an allowed host is not loopback, and never signs.

## The tools

Nine tools answer in a few lines of plain language with structured data behind them.

| tool | what a user gets | replaces from v2 |
|---|---|---|
| `balances` | on one chain, an owner's native balance and the balances and allowances of the ERC-20 tokens the caller names; for a token contract and id, the NFT's owner, metadata URI or ERC-1155 balance | `get_balance`, `get_token_balance`, `get_allowance`, `get_nft_info`, `get_erc1155_balance` |
| `token` | an ERC-20's name, symbol, decimals, supply, whether it is on the bundled known-token list, and whether its code is published | new |
| `explain_tx` | who called what, tokens moved, approvals changed, the fee, why it reverted, or that it is still pending so the agent can ask again | `get_transaction`, `get_transaction_receipt`, `wait_for_transaction` |
| `inspect` | wallet, contract or delegated wallet (EIP-7702), its ENS name, proxy kind and implementation (Diamond facets too), the proxy's admin slot, and whether its code is published | `resolve_ens_name`, `lookup_ens_address` |
| `read` | view calls by name or signature with the ABI fetched, through Multicall3 where the chain has it | `read_contract`, `multicall` |
| `source` | verified source and ABI from Etherscan V2, Sourcify or Blockscout | `get_contract_abi` |
| `chains` | supported chains, head block, gas price, a block by number, hash or tag, and the signing account and policy when signing is on | `get_chain_info`, `get_supported_networks`, `get_gas_price`, `get_latest_block`, `get_block`, `get_wallet_address` |
| `prepare` | an unsigned transfer, approval or contract call, its risks first, and four ways to hand it to a wallet | the preparation half of the four write tools |
| `submit` (opt-in) | one transfer or ERC-20 approval, signed and sent once the policy allows it and the person approves it, then its receipt or its hash as pending | `transfer_native`, `transfer_erc20`, `approve_token_spending` |

v2's `write_contract`, `sign_message` and `sign_typed_data` have no replacement that signs: `prepare` builds the contract call for a person's own wallet, and nothing signs a message.

Three prompts serve as slash-command entry points for chat users (`analyze_wallet`, `diagnose_transaction` and `explore_contract`), and the `evm://networks` resource lists the supported networks.

The server gives no prices or USD values, and it cannot search a wallet for tokens the caller has not named.

## Sending safely

`prepare` needs no key and is the default. It asks the node for a gas estimate at the chain's current fees, refuses a gas price of 0, and hands the transaction off four ways: an EIP-681 link a wallet opens, a Safe Transaction Builder batch file, a `cast send` command and the raw fields. The estimate shows whether the call would fail at the latest block. It is not a simulation of effects, and the server never presents it as proof that a transaction is safe. Risky calls are recognised from the calldata (unlimited approvals, `setApprovalForAll`, permits, `upgradeTo`, `transferOwnership`, Safe module changes) and lead the summary. An unlimited approval is refused unless the caller passes `confirmUnlimited: true`.

With `EVM_REVIEW_PAGE` set, `prepare` can also return a link to a page on the local machine where the person reviews the transaction and signs in a browser wallet. The page signs nothing itself.

`submit` signs only what the server can describe in full: a native transfer, an ERC-20 transfer or an ERC-20 approval. It refuses any other contract call under every policy, `off` included, and any transaction whose gas estimate fails. It exists only in the MCP server over stdio, and only when a signer is configured (see [Wallet access](#wallet-access)). HTTP is excluded, and so is the CLI, where an agent with a shell can drive a pseudo-terminal and answer its own prompt.

Under `standard` and `strict`, the policy checks each send as follows:

- every asset that moves, native currency included, needs a cap per transaction and per rolling 24 hours in its own units, never USD, so a missing price cannot open it;
- the maximum fee (gas times the highest fee per gas) counts against the native cap, and the fee per gas cannot pass twice the current estimate;
- an approval counts against the cap of the token it approves, so an unlimited one never fits;
- recipients come from an allowlist and approval spenders from a separate one, always under `strict`, and under `standard` when the policy file gives the list;
- a risk flag stops the send or is shown in the form, as the preset or the policy file sets it.

A symbol in the caps covers only native currency and tokens on the bundled known list. Any other token, whatever symbol it reports, needs a cap keyed `<chainId>:<address>` in a policy file.

Spending is recorded as timestamped entries in a local ledger file that every server the user runs shares, one window per asset per chain. A send takes the lock, debits the ledger, releases the lock and only then signs and broadcasts. The debit comes back only when signing fails or the node clearly rejects the transaction. An unclear reply or none at all keeps the debit and returns `DELIVERY_UNKNOWN` with the hash the transaction would have, so the agent looks that hash up instead of sending again. The lock records its process id and expires, so a crashed server cannot wedge it. The ledger is never pruned.

Confirmation uses MCP's multi round-trip pattern. The tool returns a form with the network, the amount, every address the transaction names in full, the most the fee can come to and any warning, and the person types back a single-use code. The request state is sealed, single-use and valid for five minutes, and it is bound to what the person saw: the transaction, the fee ceiling and a preflight warning, its wording included. If the transaction or the warning has changed when the person approves, or the fee has risen past that ceiling, the server refuses and the agent can ask again. A client that cannot show a form, a person who declines or closes it, and a wrong code all end in a refusal with nothing signed. A client that answers forms by itself defeats this step, which is why the caps and risk stops still apply after it.

Once broadcast, a send that is not mined within about 30 seconds returns its hash and a pending status, never an error an agent might answer by sending again.

## Wallet access

v2 asks for a raw private key in the client config, and today's agent incidents show why that is the weakest place for one. In May 2026 a reply crafted for an agent made Bankr's trading bot move between $150,000 and $200,000 (reports differ) from a wallet tied to an AI assistant on X, without any key leaking ([Cointelegraph](https://cointelegraph.com/news/grok-bankr-wallet-free-nft-prompt-injection)); a measurement of paid and free LLM API routers found some injecting tool calls, and one drained a test key ([arXiv 2604.08407](https://arxiv.org/abs/2604.08407)); and once an EOA signs an EIP-7702 authorization to a sweeper contract, every later deposit is swept ([arXiv 2512.12174](https://arxiv.org/abs/2512.12174)). Current practice gives three answers: keep the key where the agent cannot read it, enforce limits outside the model, and put a human or an onchain rule in front of anything unusual.

v3 follows that while leaving every safeguard as the user's choice. Before a signer is configured the server only prepares. Once a user configures one, they pick where the key lives and how much the server checks, from documented presets down to a plain `off`. Nobody is pushed onto a hosted service or a smart account.

### What the field ships

**Keys the agent never holds.** Hosted wallet services keep keys in enclaves and check every request against a policy before signing: Coinbase's server wallets and Agentic Wallets with per-session and per-transaction caps ([CDP Wallets](https://www.coinbase.com/developer-platform/discover/launches/cdp-wallets-launch), [Agentic Wallets](https://www.coinbase.com/developer-platform/discover/launches/agentic-wallets)), Turnkey with default-deny policies where DENY beats ALLOW and agents must not be root users ([Turnkey agentic wallets](https://docs.turnkey.com/features/policies/delegated-access/agentic-wallets)), Privy with recipient, contract, calldata and rolling 24-hour caps ([Privy policies](https://docs.privy.io/controls/policies/overview)), and Lit's Vincent with user-owned policies run in Lit Actions ([Vincent](https://github.com/LIT-Protocol/Vincent)). Self-hosted, Web3Signer serves `eth_signTransaction` for keys held in AWS KMS, Azure Key Vault or HashiCorp Vault ([Web3Signer with AWS KMS](https://docs.web3signer.consensys.io/how-to/store-keys/vaults/aws/kms-execution-layer)), and geth's Clef does the same for local keystores with JavaScript rules files ([Clef rules](https://geth.ethereum.org/docs/tools/clef/rules)). A hardware wallet adds a physical button.

**Scoped onchain permissions.** A smart account can give the agent its own key and let a contract bound it, so even a stolen agent key or a compromised host loses at most the grant. Safe's Allowance Module gives a delegate per-token budgets that reset ([Safe agent with a spending limit](https://docs.safe.global/home/ai-agent-quickstarts/agent-with-spending-limit)), and the Zodiac Roles Modifier scopes targets, selectors and parameters ([Roles Modifier](https://github.com/gnosisguild/zodiac-modifier-roles)). ERC-7579 accounts install session validators with spending-limit, target and expiry policies ([Smart Sessions](https://github.com/erc7579/smartsessions), [ERC-7579](https://eips.ethereum.org/EIPS/eip-7579)) on top of ERC-4337 ([ERC-4337](https://eips.ethereum.org/EIPS/eip-4337)), and EIP-7702 lets an existing EOA run that account code ([EIP-7702](https://eips.ethereum.org/EIPS/eip-7702)). ERC-4337 and EIP-7702 are final, while ERC-7579 and ERC-7715, the wallet request for such a grant (`wallet_requestExecutionPermissions`), are drafts; MetaMask ships ERC-7715 today ([ERC-7715](https://eips.ethereum.org/EIPS/eip-7715), [MetaMask Advanced Permissions](https://docs.metamask.io/smart-accounts-kit/concepts/advanced-permissions/)).

**Human in the loop.** MCP form elicitation asks the user inside the client, and URL elicitation sends them out of band to a page the server names; the spec reserves the URL mode for sensitive steps and says form mode must not collect secrets ([MCP elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)). EIP-681 links and WalletConnect hand the transaction to the user's own wallet ([EIP-681](https://eips.ethereum.org/EIPS/eip-681)). MetaMask's Agent Wallet simulates and threat-scans every transaction and holds flagged ones for approval ([Agent Wallet](https://docs.metamask.io/agent-wallet)).

### One signer interface

A signer is a small interface over an account: `address()`, `signTransaction(tx)`, `describe()` for the `chains` tool and the confirmation form, `backend`, and an optional `verify()` that a remote signer uses at startup to prove the service holds the key. `submit` calls it only after the policy and the confirmation pass, so every backend gets the same checks. Signing is opt-in: `EVM_SIGNER` picks the backend, and a key in the environment does nothing until it is set.

| `EVM_SIGNER` | where the key lives | settings |
|---|---|---|
| unset | nowhere: the server only prepares, the default | none |
| `keystore` | an encrypted Web3 Secret Storage file, the format geth and `cast wallet import` write, with its password in the OS keychain (macOS Keychain, Secret Service, Windows Credential Manager, through an optional native dependency) or, weaker, in a password file | `EVM_KEYSTORE_FILE`, `EVM_KEYSTORE_PASSWORD_FILE`, `EVM_SIGNER_ADDRESS` |
| `env` | the client config, as in v2 | `EVM_PRIVATE_KEY`, or `EVM_MNEMONIC` with `EVM_ACCOUNT_INDEX`; optionally `EVM_SIGNER_ADDRESS` |
| `remote` | a remote signer: Web3Signer's `eth_sign*` methods (local, KMS or Vault keys) or Clef's `account_sign*` API, two small adapters | `EVM_SIGNER_URL`, `EVM_SIGNER_ADDRESS`, `EVM_SIGNER_PROTOCOL` |

The server checks its signer at startup and refuses to start when it cannot use it, or when `EVM_SIGNER_ADDRESS` names a different account from the key's. A transaction that comes back from a remote signer is compared with the one the server asked for (signer, type, chain, nonce, recipient, amount, data, gas and fees) before it is sent.

`evm-cli wallet` creates and imports keystores, stores the password in the keychain and prints the client config. The server never takes a key, password or mnemonic through a tool or an elicitation form.

### Policy presets

`EVM_SIGNING_POLICY` takes a preset or the absolute path of a policy file; a configured signer without it gets `standard`. A file starts from the preset named in `extends`, or from `standard`, and may set `allow`, `spenders`, `caps`, `confirm`, `flags` and `preflight`. An unknown field is refused at startup.

- **`strict`**: both allowlists and per-asset caps required, every risk flag and a preflight command's warning a hard stop, confirmation on every send. A file cannot loosen any of this.
- **`standard`**: any destination unless the file lists some, a cap for every asset that moves, set in `EVM_SIGNING_CAPS` (for example `ETH:0.05/0.2,USDC:100/500`) or a policy file, the high-risk flags refused, a preflight command's warning shown in the form without refusing, and confirmation on each send. `EVM_SIGNING_CONFIRM=never` turns confirmation off for an unattended agent that relies on caps alone.
- **`off`**: no allowlist, caps, fee ceiling, risk stops or confirmation, unless `EVM_SIGNING_CONFIRM=always` asks for it. The server still refuses contract calls and transactions that would fail, and still redacts secrets. It logs a warning at startup, and `chains` reports the policy so the agent and user can see it. A file that starts from `off` may set only `confirm`.

Remote signers can run their own rules on top (Clef rules, for example), whatever the server is told. The server's policy protects against a misled agent, while only a key held elsewhere with its own limits protects against a compromised host.

### The preflight command

Outside data, such as scam lists, comes from an opt-in local command that runs before `submit` signs (#43). The policy file names one `command`, an argument list run without a shell, and `onError`:

```json
{ "extends": "standard", "preflight": { "command": ["/usr/local/bin/check-transaction"], "onError": "block" } }
```

For a send the policy already allows, the server writes `{chain_id, to, value, data}` to the command's standard input (`value` a decimal wei string) and reads back a `decision` of `allow`, `warn` or `block` with a `reason`. `onError` (`warn` or `block`) is required and covers a command that fails to start, exits non-zero, runs past 10 seconds, prints over 16 KiB or prints anything but the answer. `preflight` has no other field. The command inherits a fixed list of environment variables (`PATH`, home and temporary folders, locale, proxy and certificate settings), so no key or RPC URL reaches it. There is no `url` mode: a service sits behind a command the user picked.

The command can only make a send stricter: `allow` lifts no refusal, `warn` raises the `hook-warning` flag, `block` refuses. With confirmation on it runs twice, before the form and after the person approves, so it gives the same reason for the same transaction. It runs for `submit` only.

`warn` lets the send continue under `standard`, so an unattended agent sets `hook-warning` to `stop` in the policy file, or has its command answer `block`. A command that could check only part of a transaction answers `warn` and says in `reason` what it did not check, because an `allow` is not shown to anyone and would read as a complete check.

## Threat model

**Prompt injection** is the main risk: onchain text, web pages and tool results can steer the agent. The server treats every tool call as untrusted and enforces the policy and confirmation itself, never trusting what the agent says a transaction does. Under `off` this protection is gone by the user's choice.

**An agent that can write files** can edit the policy file, turn confirmation off or delete the ledger, which resets the 24-hour window. Both files stay out of any agent's reach, and a signing key holds no more than its caps.

**Log and prompt leakage.** Keys never appear in tool results, errors or logs, and `keystore` and `remote` keep the key out of the client config that agents with file access can read. That protects against an agent that can read files, not one with a shell, which can query the keychain. A keystore password file is as exposed as a plaintext key.

**A compromised host** can read the keystore and its password, edit the policy file and ledger, and forge confirmations. Only `remote`, with a signer that enforces its own rules, bounds the loss there.

**Malicious delegation.** `inspect` reports when a wallet is already delegated (EIP-7702) and to what, and no tool signs an authorization.

**Contracts under someone's control.** `inspect` reports a proxy and its admin slot, not who holds the admin key, whether the contract was upgraded recently or what a timelock has queued. A person or a preflight command has to check those.

**A hostile or slow preflight command.** The command is trusted code the user chose, and it runs with their rights, so the design limits what it can do to a send, not to the machine. It sees four transaction fields and none of the server's secrets. One that always allows weakens nothing, and one that always blocks denies service but spends nothing. One that hangs is stopped after 10 seconds, along with the processes it started (on Windows, only the command itself), and it runs before the ledger is touched, so it cannot hold up another server's sends. Its reason is cleaned like onchain text, cut to 200 characters and shown as the command's. An `allow`'s reason is ignored, so a command cannot lend a send credibility, and its standard error is discarded.

## How every result reads

The text content is a short plain-language summary. `structuredContent` carries the data, a `meta` object (chain id, block number and hash, endpoint labels) and `truncated` when a list was cut. Amounts come out as `{raw, decimals, formatted}` and go in as decimal strings, never floats. Token names, ENS records, revert strings and other onchain text are attacker-controlled: control and bidirectional-override characters are stripped, quotes escaped and length capped at 256. Errors carry a `code`, a message, the `next` step and whether a retry may help.

An unknown chain is an error, never a silent switch to mainnet. The operator owns the RPC: `EVM_RPC_<chainId>` sets a chain's endpoints with failover, `EVM_CHAINS_FILE` adds chains, and viem's public default is labelled `public`. Tools take a chain id or name, never a URL, endpoints appear only by label (`EVM_RPC_8453#1`), and every result is scrubbed of configured URLs, private keys, mnemonics and `ETHERSCAN_API_KEY`.

## Dependencies

v3 runs on Node.js 22 or later. `package.json` has the exact version of each dependency. A weekly workflow fails on an advisory, a deprecated direct dependency or a newer stable MCP specification, and Dependabot opens the upgrade PRs.

## Planned

None of this is in 3.1.1. The release numbers are targets.

### Signers

The server recognises these `EVM_SIGNER` values and refuses them as not yet available:

| `EVM_SIGNER` | where the key lives | target |
|---|---|---|
| `ledger` | a Ledger device over USB, whose screen is a second confirmation, never a replacement for the policy | 3.2 |
| `safe` | an agent key that is a Safe Allowance Module delegate or holds a Roles Modifier role, so the Safe enforces the caps onchain | 3.2 |
| `adapter:<package>` | a hosted wallet service through an adapter package the user installs, which keeps the provider's SDK out of the core | interface in 3.2, adapters as they come |
| `session` | an ERC-7579 session key on a smart account or a 7702-delegated EOA, granted through ERC-7715 once it is final | 3.3 |

`safe` and `session` do not sign the prepared call itself but wrap it (`execTransactionWithRole`, an allowance transfer, a user operation for a bundler), so the interface gains an `execute(prepared)` step, and the policy runs on the inner call before it is wrapped. An adapter package runs in the server process next to every secret, so it is trusted code: the server loads only an exact name and pinned version from the user's own config, never one an agent or tool argument names.

### Batched calls and deploys

`prepare` builds one call at a time. Batched calls (EIP-5792 `wallet_sendCalls`) and contract deploys from bytecode or a Foundry artifact are targeted at 3.2.

### Not scheduled

- **Contract calls through `submit`.** Signing a call the server cannot describe needs its full effect: a simulation with a call tree, every selector resolved, and delegatecalls limited to known proxies.
- **A `sign` tool for messages and typed data.** It needs its own rules: listed verifying contracts and sign-in domains, permits counted against the caps, and refusals for raw hashes, Seaport orders, `SafeTx` payloads and EIP-7702 authorizations.
- **Control checks in `inspect` and `prepare`.** Who controls a contract (a key, a Safe and its threshold, a timelock and its delay), whether it was upgraded in the last 30 days, and what its timelock has queued, each as a flag the policy can stop on. A check that could not cover everything says so and never reads as "none found". A contract can lie about itself, so these make a weak setup easier to notice and do not prove one safe.
- **Prices and token discovery**, so `balances` can show a whole wallet with USD values.
- **Address history**, and advanced read tools for storage, logs, calldata decoding and finding the block where a view call's result changed.
- **A hosted read-only endpoint** for clients that only add remote servers. It needs authentication and an explicit flag for a public address that serves the read-only toolset.
