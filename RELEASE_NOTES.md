## [3.0.0](https://github.com/mcpdotdirect/evm-mcp-server/compare/v2.0.5...v3.0.0) (2026-12-17)

Version 3 is a rewrite for people who ask an assistant about the chain and don't want to read JSON. Eight tools replace the old set, each answers in a short plain summary, and the server no longer signs or sends anything: it prepares a transaction and you approve it in your own wallet. It removes tools and changes a few defaults, so read the upgrade note first.

### Upgrading

* **The tools are new.** `chains`, `inspect`, `token`, `balances`, `read`, `source`, `explain_tx` and `prepare` replace every v2 tool. Tools take `chain` where v2 took `network`, and a chain name, alias or chain id all work. `docs/reference.md` has the full reference.
* **Signing and sending are gone.** `transfer_native`, `transfer_erc20`, `approve_token_spending`, `write_contract`, `sign_message` and `sign_typed_data` are removed, and no setting brings them back. `EVM_MCP_ENABLE_SIGNING`, `EVM_PRIVATE_KEY` and `EVM_MNEMONIC` do nothing, so leave them unset. `prepare` builds an unsigned transfer, approval or contract call and shows what it does, and you sign it in your wallet.
* **Results come in two parts.** The text a person reads is a short summary with one suggested next step. The details, including the chain id, the block, amounts as `{ raw, decimals, formatted }` and errors with a stable `code`, are in `structuredContent`. Code that parsed v2's JSON text needs to read `structuredContent` instead.
* **HTTP mode is stateless and local only.** It serves Streamable HTTP at `http://127.0.0.1:3001/mcp` with a fresh server for each request, so there are no sessions. `MCP_HOST` and `MCP_ALLOWED_HOSTS` accept loopback addresses only, and the server refuses to start with anything else instead of logging a warning.
* **Node.js 22 or later is required.** v2 ran on Node.js 20.
* **To stay on v2,** pin `@mcpdotdirect/evm-mcp-server@2.0.5`.

### What's new

* `balances` reads the native balance and the tokens you name for an address or ENS name in one answer (or the owner of a given NFT), and `explain_tx` says in plain words what a transaction did or why it failed.
* `prepare` covers native and token transfers, approvals and arbitrary contract calls. It shows every argument that gets signed, flags a token call hidden inside a wrapper, and refuses an unlimited approval unless you pass `confirmUnlimited: true`. It also gives an EIP-681 link and a card to check against what your wallet shows.
* `inspect`, `token`, `read` and `source` look up an address, a token, a view call and the verified source of a contract. `read` takes a function name or a full signature and decodes outputs and errors by position.
* Three prompts (`analyze_wallet`, `diagnose_transaction`, `explore_contract`) and the `evm://networks` resource remain.
* `evm-cli` runs the same tools from a shell, and `@mcpdotdirect/evm-mcp-server/core` exports them as a library.
* An opt-in local review page (`EVM_REVIEW_PAGE=1`) lets you sign a prepared transaction in a browser wallet.
* The server speaks MCP 2026-07-28 and still answers 2025-11-25 clients, on MCP SDK v2.

### Networks

* The chain list now comes from viem, so every chain viem knows works by name or id, including Plasma, X Layer and MegaETH. (#19)
* A chain that isn't in the list returns a clear error instead of an answer for the wrong chain. Add your own with `EVM_CHAINS_FILE`, and point any chain at your own node with `EVM_RPC_<chainId>`. Extra endpoints are tried in order, and keys in endpoint URLs are removed from every answer.
* `ETHERSCAN_API_KEY` lets `source` and `read` try Etherscan first. Without it they still find verified contracts on Sourcify and Blockscout.

### Fixes

* A balance lookup that times out now says the node is unavailable and can be retried, instead of reporting that the address holds nothing. (#73)
* The gas price is read from the node as its own figure and no longer reported as the base fee. (#77)
* Each HTTP request gets its own server, so concurrent clients can no longer share state. (#76)
* Amounts are parsed exactly, and a malformed amount or address is rejected before a transaction is built. (#53)
* Calldata, outputs and revert reasons decode by position, so duplicate and unnamed arguments show correctly.
* Secrets in RPC URLs and node error messages are removed before anything reaches the person.

### Publishing

* The release job typechecks and builds with the same Bun version CI tests with.
