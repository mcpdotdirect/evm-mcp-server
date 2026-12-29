## [3.1.0](https://github.com/mcpdotdirect/evm-mcp-server/compare/v3.0.0...v3.1.0) (2026-12-29)

Your assistant can now send a payment itself, once you approve it, if you choose to set that up. Signing is off until you turn it on. Without it the server works as 3.0.0 did: it reads the chain, prepares the transaction, and you sign it in your own wallet.

3.0.0 said the server no longer signs or sends anything. That stays true by default. If you give the server a signing key and limits, it can now send transfers and token approvals within them. The v2 signing tools are not back. The new `submit` tool does this job, and it asks you before each send unless you turn that off.

### What you can do now

Ask for something like "send 10 USDC on Base to this address" or "approve 50 USDC for this spender". Before anything is signed, your app shows a form with what will happen, the network, the full address that receives the money or may spend it, and the most the gas fee can be. Type the six-digit code it shows to approve, or close the form to stop. You then get the transaction hash, and whether it went through if it is mined in time.

The server signs transfers and token approvals only. Other contract calls are still prepared for your own wallet. Your app has to be able to show the form: if it cannot, nothing is sent and you get the prepared payment to sign yourself.

### Turning it on

Signing works when your app starts the server itself (stdio, the usual setup). HTTP mode never signs.

The simplest way is a new key in an encrypted file:

1. In a terminal, run `npx -p @mcpdotdirect/evm-mcp-server@3.1.0 evm-cli wallet create`. It asks for a password, stores it in your system's keychain (tried on macOS only; the reference covers computers without one) and prints the config to paste into your app.
2. Add limits to the `env` block of that config, such as `"EVM_SIGNING_CAPS": "ETH:0.05/0.2"`: at most 0.05 ETH per send and 0.2 ETH in 24 hours. Without limits nothing is sent.
3. Back up the key file and its password, then fund the address with no more than you are prepared to lose.

If you already have a key, `evm-cli wallet import` puts it in the same kind of file. `EVM_SIGNER=remote` asks a Web3Signer or Clef service to sign, so the server never holds the key. `EVM_SIGNER=env` reads `EVM_PRIVATE_KEY` or `EVM_MNEMONIC`.

### What stops a bad send

* **Limits.** Every coin or token that moves needs a limit per send and per 24 hours, and the gas fee counts too. To send a token you need a limit for the token and one for the coin that pays the fee.
* **Checks before you are asked.** The server refuses a transaction the network says would fail, an unlimited approval, and a fee more than twice the current estimate.
* **Your approval.** Nothing is signed until you type the code from the form, unless you have turned the form off.
* **Address lists, if you want them.** A policy file can name the only addresses that may receive money or be allowed to spend it. The `strict` preset requires both lists.
* **Your own check, if you want one.** A policy file can name a command on your computer that looks at each transaction and can block it or add a warning. It can only make the rules stricter. With the form off, a warning is by default only logged and the send goes ahead, so for an unattended setup have the command answer `block` and set its `onError` to `block`. Thanks to @AvrahamAdvisory for this feature (#96).

What these do not cover:

* Limits count per network. `ETH:0.05/0.2` allows 0.2 ETH a day on each network, not in total.
* By default any address can receive, up to your limits. An assistant tricked by hidden instructions can spend that much.
* The form is only as safe as the app that shows it. An app that answers forms on its own approves on its own, and `EVM_SIGNING_CONFIRM=never` removes the form.
* `EVM_SIGNING_POLICY=off` removes the limits and the checks, and by default the form too, so the assistant can send anything without asking you. Use it only with a throwaway key that holds money you can afford to lose.
* An assistant that can also edit files or run commands on your computer could change your limits or get at the key.
* A signing service does not know about these limits. Let only this server reach it, and set limits in the service too.
* On Base, Optimism and other OP Stack networks there is a separate data fee. The fee ceiling and your limits do not include it.

### Upgrading

* **If you change nothing, nothing new happens.** Signing needs `EVM_SIGNER`. An `EVM_PRIVATE_KEY` or `EVM_MNEMONIC` already in your config signs nothing, and the server says so once at startup.
* **To update,** change the version in your app's config to `@mcpdotdirect/evm-mcp-server@3.1.0`.

### Details

* `submit` is listed only when signing is set up. `chains` then says which account the server can sign as.
* `EVM_SIGNING_POLICY` takes `standard` (the default), `strict`, `off` or the path of a JSON policy file.
* What has been spent is recorded in `~/.evm-mcp-server/ledger.jsonl`, shared by every server your user runs. `EVM_SIGNING_LEDGER` moves it.
* A send ends as `sent`, `pending`, `reverted` or `refused`. If the server cannot tell whether the network got the transaction, it says so, gives the hash and keeps the amount counted. Check that hash before trying again.
* The remote signer has been run against Web3Signer 26.12.0 and Clef 1.17.3 on a local chain.
* Every setting is in the [reference](https://github.com/mcpdotdirect/evm-mcp-server/blob/v3.1.0/docs/reference.md#submit).

### Fixes

* `prepare` works on chains without EIP-1559 fees, where it returned an error before.

### Dependencies

* MCP TypeScript SDK 2.6.0 and viem 2.58.15.
* New optional dependency `@napi-rs/keyring` 2.1.3, a prebuilt binary that reaches the system keychain for keystore passwords.
