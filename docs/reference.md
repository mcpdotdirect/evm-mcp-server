# Developer reference

This is the full reference for the EVM MCP server: an MCP server, a shell binary (`evm-cli`), and a library (`@mcpdotdirect/evm-mcp-server/core`), built on the same tools. The [README](../README.md) is for the person acting on the results; this is for the developer composing the tools into something larger. Nothing the README's plain summaries stop saying is lost: it all stays in `structuredContent` and in `evm-cli --json`. The design behind the plain-language output is in [ux.md](ux.md).

## How it works

**Every answer says where it came from.** A tool replies with a short plain-language summary written for the model, and `structuredContent` carries the data with a `meta` object: chain id, block number and hash, and the endpoint labels it used. Amounts go out as `{raw, decimals, formatted}` and come in as decimal strings, never floats. An error carries a stable `code`, the `next` step to take, and whether a retry may help.

**The summary is for the person; the detail is for you.** The server's `instructions` field tells the assistant to lead with what a result means in plain words and to keep base units, full calldata, selectors, raw hex, and the `cast` and Safe handoffs out of what it tells a non-technical person unless they ask. Those internals never leave `structuredContent`, so an agent that wants them has them.

**An unknown chain is an error.** Any chain viem ships with a public RPC resolves by name or id (`base`, `arbitrum`, `8453`), and a chains file adds your own. Anything else stops with an error instead of quietly reading mainnet.

**It finds the ABI itself.** `read`, `inspect` and `explain_tx` take the ABI from verified source on Etherscan, Sourcify or Blockscout, following a proxy to its implementation and a Diamond to its facets. A full function signature needs no ABI, and an unverified contract still answers the standard ERC-20 views.

**By default it holds no key and never sends.** Signing is optional and described under `submit` below. No tool reads a wallet. `prepare` asks the node for a gas estimate, which shows whether the call would error at the latest block, but it does not simulate the effects, and it goes stale within seconds. Its summary leads with risks such as unlimited approvals, `setApprovalForAll`, permits, upgrades and ownership changes, and states what the transaction does; the raw fields are in `structuredContent.transaction`. Present the gas estimate as a check for obvious errors, never as proof a transaction is safe.

**Known tokens and spenders.** The server ships a snapshot of [Uniswap's default token list](https://tokens.uniswap.org) and a small curated list of well-known spender contracts (Permit2, Uniswap routers), each with a source. A token matched by chain and address is named by the list ("USDC"); one that is not is flagged as only calling itself a symbol it cannot prove. A spender on the curated list is named; one that is not is shown as a bare short address. Both lists are read at build time: the server never fetches them at runtime and works offline. Refresh the token list before a release with `bun scripts/refresh-token-list.ts`; the curated spenders are in `src/core/registry/spenders.json`.

**Onchain text is untrusted.** Token names, NFT metadata, ENS records and revert reasons are written by whoever deployed the contract. The server removes invisible characters such as bidi overrides, escapes quotes and caps each string, but the words still reach the model. Check what an agent concludes from them before acting on it, and never let a recipient, spender or amount come from onchain text rather than from the person.

## Tools

| Tool | What it does |
| --- | --- |
| `chains` | Lists supported chains, or gives one chain's head block, gas price and endpoint labels, or a block by number, hash or tag. |
| `inspect` | Tells whether an address is a wallet, a contract or a delegated wallet (EIP-7702), with its proxy, whether its code is published, and its ENS name. |
| `token` | Gives an ERC-20's name, symbol, decimals and total supply at a block, whether it is on the known-token list, and whether its code is published. |
| `balances` | Gives an owner's native and ERC-20 balances with allowances, or an NFT's owner, URI and ERC-1155 balance. |
| `read` | Calls view functions by name or signature at one block, batching up to 50 through Multicall3. |
| `source` | Fetches verified source and ABI from Etherscan, Sourcify or Blockscout, paging long files. |
| `explain_tx` | Says what a transaction did: the outcome, token transfers and approvals, the fee, and why it reverted or that it is pending. |
| `prepare` | Builds an unsigned transfer, approval or contract call, with its risks first in plain words, for a person to sign. |
| `submit` | Only when the server is set up to sign: signs and sends one transfer or approval after the signing policy allows it and the person approves it in a form. |

ENS names work where a tool takes an account: `from`, a transfer's `to` and `owner` in `prepare` and `balances`, and `inspect`'s `target`. Contract, token and spender addresses, and a call's `to`, must be 0x addresses, as must every address in the other tools. The server also ships three prompts (`analyze_wallet`, `diagnose_transaction`, `explore_contract`) and the `evm://networks` resource, which lists every supported network as JSON.

### prepare

`prepare` builds the transaction and hands it to whoever controls the sending account, to approve with their own wallet or signer; it never sends. The summary states any risk first, gives amounts in whole units with the token name, names a spender on the curated list, and, when the check passes, ends with one next step: the EIP-681 link to open in the person's own wallet (transfers and ERC-20 approvals only), next to a verify card (network, amount, counterparty as first six and last four characters, sending account) to match against the wallet before approving. `structuredContent` additionally holds the base units and the raw transaction fields, and, when the check passes, a `cast send` command and a Safe Transaction Builder file. With `reviewPage: true` and the review page enabled, it also holds `handoff.reviewPage`, the local link described in The review page below.

An unlimited approval (`amount: "unlimited"`, or a `setApprovalForAll` that grants all) is refused unless the caller passes `confirmUnlimited: true`; without it, `prepare` returns a plain `INVALID_INPUT` error that says why and offers the exact amount instead. Other ways an allowance is granted, such as `increaseAllowance`, a Permit2 `approve`, a `multicall` wrapping one, or an offchain permit signed elsewhere, are flagged but not refused, since `prepare` cannot gate every path. This is the only valid request it refuses on risk grounds alone; its other refusals are for requests that cannot run as written, such as a call to an address with no code, a function whose selector does not match the verified ABI, or an argument too long to show in full. The default path is the exact amount, and the unlimited path takes a second, deliberate step.

### submit

`submit` exists only when the server is started over stdio with `EVM_SIGNER` set (see Signing policy below). It is not listed otherwise, HTTP mode never offers it, and the `chains` tool says which account the server can sign as when it is on. It signs and sends one native or ERC-20 transfer, or one ERC-20 approval, from that account. It takes the arguments of `prepare` except `from` and `reviewPage`: the sender is always the signer, and a key, password or mnemonic is never an argument of any tool.

It does its work in this order:

1. It asks the node whether the transaction would go through, and builds the same summary and risk flags `prepare` does. A contract call is refused, under every policy including `off`, because the server cannot show everything such a call does; so is a transaction whose gas estimate fails. Both refusals point to `prepare`.
2. It checks the signing policy: allowlists, caps for every asset that moves (with the maximum network fee counted against the native cap), the risk flags, and a maximum fee no more than twice the chain's current estimate (the policy `off` skips these checks). An unlimited approval is one of those flags, so `standard` refuses it even with `confirmUnlimited` unless a policy file sets `unlimited-approval` to `warn`, and `strict` always refuses it. It then runs the preflight command, when the policy file names one (see The preflight command below). The command receives only the chain, the destination, the value (in wei, as a decimal string) and the calldata, runs in both rounds of a confirmation, and can only stop the send or add a warning to it.
3. Unless the policy says to send without asking, it shows the person a form through the client (MCP elicitation) with the network, the amount, each address the transaction names in full (recipient, spender and token contract, because a shortened address can hide a lookalike) and the most the gas fee can come to, rounded up to a round number (the caps and the fee check use the fee itself). The person types the short code shown in the message to approve; declining or closing the form stops it, and a wrong code is refused, after which the assistant can ask again. The code keeps a person from approving by reflex; it does not stop a client that reads the message and answers by itself, so the form is only as safe as the client that shows it. The form is the only way to approve: a client that cannot show one gets a refusal, and no tool argument can stand in for the person. The server keeps what was approved, the fee ceiling included, in a sealed, single-use state that expires after five minutes, so a second call cannot reuse it. If the transaction or the fee has changed beyond what was shown by the time the person approves, the server refuses and asks again rather than signing the new one.
4. It reserves the amount in the spend ledger, then signs with the account's next nonce and sends. Sends from one server are queued per chain and account, and each reads the account's pending nonce after the one before it was accepted. An endpoint that does not count a just-accepted transaction as pending (some rollup replicas) can still hand out the same nonce twice, so send one at a time on those chains and let only one server send from an account on each chain. The reservation is returned only when signing fails or the node answers that it rejects the transaction (an error code and wording such as insufficient funds or a gas limit too low). If the network does not answer cleanly, or answers in a way that could mean an earlier attempt landed, the spend stays reserved and the call fails with `DELIVERY_UNKNOWN`: it is not known whether the network received the transaction. The error carries the hash the transaction would have, and the next step is to look that hash up and check the account's recent transactions before trying again.

A result has a `status`: `sent` (mined), `pending` (sent but not mined within about 30 seconds; the hash is returned so the person can follow it), `reverted` (mined but failed; the fee was spent) or `refused` (nothing was sent, usually nothing was signed either, and `next` says what to do instead). A refusal carries `prepare`'s summary when it can build one, so the person can still make the payment in their own wallet. The fee the policy counts, and the form shows, is the maximum gas fee of the transaction; on a chain that also charges a data fee for posting it to the layer below (the OP Stack: Base, Optimism and the like), that extra fee is neither shown as part of the ceiling nor counted against the cap. The form says so when the chain's definition lists the OP Stack fee contract, as viem's do for those chains; a chain from `EVM_CHAINS_FILE` without it, or another rollup with a fee of its own, gets no such note.

Coming from v2: its tools are replaced by the ones above, and the v2 signing and transfer tools are gone. `EVM_MCP_ENABLE_SIGNING` no longer does anything, and a key in the environment is not used unless `EVM_SIGNER=env` is set as well. `prepare` builds the transaction for a person to sign, and `submit` signs it only in the mode and with the limits described here.

## From a shell: evm-cli

The package ships a second binary that runs the same tools without an MCP client, for agents that have a shell and for scripts. It reads the same environment variables as the server.

```bash
npx -p @mcpdotdirect/evm-mcp-server evm-cli chains --query base
npx -p @mcpdotdirect/evm-mcp-server evm-cli read --chain base \
  --address 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 \
  --function "balanceOf(address) view returns (uint256)" \
  --args 0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045
```

`evm-cli tools` lists the tools and `evm-cli <tool> --help` their parameters. `--json` prints the whole result instead of the summary. It exits 0 for an answer, 1 when the tool returns an error and 2 when the command line is wrong.

### Keystores: evm-cli wallet

`evm-cli wallet` makes the keystore files the `keystore` signer opens and stores their passwords in the OS keychain. It asks for every key and password at a hidden prompt (except `import --from-env`, which reads the key, and `EVM_ACCOUNT_INDEX` for a mnemonic, from the environment of the shell it runs in), refuses to run when stdin or stderr is not a terminal (so a secret is never read from a pipe or a flag), and never prints a key or a password. There is no export, so back up a keystore made with `create` together with its password: they are the only copy of the key. Run it as `npx -p @mcpdotdirect/evm-mcp-server@3.1.1 evm-cli wallet <command>`, with the version the server runs. It needs the OS keychain: where there is none, make the keystore with another tool (such as `cast wallet new <folder>`) and give the server its password with `EVM_KEYSTORE_PASSWORD_FILE`.

```bash
evm-cli wallet create                     # a new key
evm-cli wallet import                     # type a private key you already have
evm-cli wallet import --from-env          # move EVM_PRIVATE_KEY, or EVM_MNEMONIC at EVM_ACCOUNT_INDEX
evm-cli wallet import --keystore <file>   # store the password of a keystore geth or cast wrote
evm-cli wallet list
evm-cli wallet address --keystore <file>
```

`create` and `import` write `<address>.json` (scrypt with n = 2^18, as geth does) into `~/.evm-mcp-server/keystores`, or the folder `--dir` names. The folder is created private to the user and the file readable only by them, and an existing keystore for the account is refused before any password is asked for and never overwritten. So is an account whose password the keychain already holds, since that password may open another keystore; once no keystore needs that password, remove the entry (on macOS, `security delete-generic-password -s evm-mcp-server -a <checksummed address>`; elsewhere, with the system's keychain manager) and run the command again. A new password must be at least 8 characters and is asked twice. The password goes into the keychain entry the server reads (service `evm-mcp-server`, account the checksummed address), and the MCP client config for the keystore signer is printed on stdout, with the human messages on stderr. `import --keystore` checks the password against the file before storing it, refuses when the keychain already holds a different password for the account, and for a file without an `address` field adds `EVM_SIGNER_ADDRESS` to the config. A path option that contains a key is refused, so a key pasted in the wrong place is never echoed back. Moving a key from `EVM_PRIVATE_KEY` or `EVM_MNEMONIC` this way leaves the old config untouched: remove the key from it once the new config works. `list` shows each keystore's address and whether the keychain holds its password. It reads only the `address` field, so a file without one (as `cast` writes) is listed as an unknown address; a missing folder lists as empty and an unreadable one is refused. It exits 0 on success, 1 for a refusal and 2 for a wrong command line.

## The core library

From TypeScript, `@mcpdotdirect/evm-mcp-server/core` exports the same tools as plain definitions with Zod schemas and types:

```typescript
import { callTool } from "@mcpdotdirect/evm-mcp-server/core";

const result = await callTool("balances", { chain: "base", owner: "vitalik.eth" });
console.log(result.summary, result.data);
```

## Install and connect

The server runs with `npx`. Add it to your MCP client's config (`claude_desktop_config.json` for Claude Desktop, `.cursor/mcp.json` for Cursor):

```json
{
  "mcpServers": {
    "evm-mcp-server": {
      "command": "npx",
      "args": ["-y", "@mcpdotdirect/evm-mcp-server@3.1.1"]
    }
  }
}
```

With the Claude CLI it is one line:

```bash
claude mcp add evm-mcp-server -- npx -y @mcpdotdirect/evm-mcp-server@3.1.1
```

For a client that connects over HTTP, run `npx -y @mcpdotdirect/evm-mcp-server@3.1.1 --http`. It serves stateless Streamable HTTP at `http://127.0.0.1:3001/mcp`, with a health check at `/health`, and binds to localhost only because the transport has no authentication.

Node.js 22 or newer is required. Both transports speak MCP 2026-07-28 and still serve 2025-11-25 clients.

## Configuration

Every setting is an optional environment variable. Tools default to Ethereum mainnet when no `chain` is given.

- `EVM_RPC_<chainId>` sets your own endpoints for a chain, comma-separated and tried in order, such as `EVM_RPC_8453="https://base-mainnet.g.alchemy.com/v2/KEY,https://mainnet.base.org"`. Without it a chain uses viem's public default, which can be rate-limited. Endpoints are called without following redirects, so give the URL a provider redirects to.
- `EVM_CHAINS_FILE` points at a JSON file of chains to add or override, which is also how to reach a local node such as anvil:

  ```json
  { "chains": [{ "id": 777, "name": "My Chain", "aliases": ["mychain"],
    "nativeCurrency": { "name": "Ether", "symbol": "ETH", "decimals": 18 },
    "rpcUrls": ["https://rpc.mychain.example"] }] }
  ```

- `ETHERSCAN_API_KEY` lets `source` and `read` try Etherscan's V2 API first. Without it they still find verified contracts on Sourcify and Blockscout.
- `MCP_HOST` (default `127.0.0.1`), `MCP_PORT` (default `3001`) and `MCP_ALLOWED_HOSTS` configure HTTP mode. All three accept loopback addresses only, and the server refuses to start otherwise.
- `EVM_SIGNER` chooses which signer the server uses; unset (the default) means it only prepares transactions. `env` uses the key in `EVM_PRIVATE_KEY` (64 hex characters, with or without `0x`) or the BIP-39 mnemonic in `EVM_MNEMONIC` (12 to 24 English words, checksum checked). Set one of the two, not both. `EVM_ACCOUNT_INDEX` (default 0) applies to a mnemonic only and is the `N` in the path `m/44'/60'/N'/0/0`, as in 2.x, so index 1 is not the second account that a wallet such as MetaMask lists. When `EVM_SIGNER_ADDRESS` is set, the server refuses to start with a key for any other account. The server checks the setting at startup, logs the account on stderr, and refuses to start, with the next step, when it cannot use it. Over stdio the `submit` tool signs with it. HTTP mode ignores `EVM_SIGNER` and never uses a key. A key in the environment without `EVM_SIGNER=env` is not used, and over stdio the server says so at startup, naming `EVM_SIGNER=env` and `evm-cli wallet import --from-env` as the two ways forward. `remote` leaves the key in a Web3Signer or Clef you run; see Remote signers below. `keystore` signs with a key kept in an encrypted Web3 Secret Storage (version 3) file, the format geth, `cast wallet` and `evm-cli wallet` write. `EVM_KEYSTORE_FILE` is the file's absolute path. The password comes from the OS keychain (macOS Keychain, Secret Service on Linux, Windows Credential Manager; it has been run on macOS and on Debian 13, arm64, and not yet on Windows) through the optional `@napi-rs/keyring` dependency, in an entry with service `evm-mcp-server` and account the checksummed address, so the client config holds no secret. This keeps the key out of the config file, not away from a program running as your user: the Keychain may prompt a program it does not know, but anything that can run node as you can read the password as the server does. `evm-cli wallet` stores it there. On macOS an entry made by another program (such as `security add-generic-password`) makes the Keychain ask before node may read it, and a server started by an MCP client cannot answer, so store the password with `evm-cli wallet`, run with the node your MCP client starts. The Keychain lets that node read the entry without asking; if it changes (an upgrade, or another install), the Keychain may ask again, so remove the entry and store the password again with `evm-cli wallet import --keystore <file>`. Where no keychain is available, `EVM_KEYSTORE_PASSWORD_FILE` names a file whose first line is the password, as geth reads it; that file is as exposed as the key itself to anything that can read it, and the server says so at startup when its permission bits let other users read it (it does not check ACLs, or Windows permissions). A keystore without an `address` field (as `cast` writes them) needs `EVM_SIGNER_ADDRESS` to name its account, whichever password source is used, and the server checks the key it decrypts against it. When `EVM_SIGNER_ADDRESS` is set, the server refuses a keystore for any other account, before it reads a password when the file names its address. A wrong password, a missing or malformed file, or a file whose address field does not match its key stops startup with the next step, and no message ever contains the password or the key. Other backends (`ledger`, `safe`, `session`, `adapter:<package>`) are planned and refused as not yet available.
- `EVM_SIGNING_POLICY`, `EVM_SIGNING_CAPS`, `EVM_SIGNING_CONFIRM` and `EVM_SIGNING_LEDGER` set the limits on what a configured signer may send and where the spend ledger lives. They are read only when `EVM_SIGNER` is set. See Signing policy below.
- `EVM_REVIEW_PAGE` is off by default; set it to `1` to let `prepare` return a loopback page where the person signs in a browser wallet. See The review page below.

## Remote signers

`EVM_SIGNER=remote` leaves the key in a signing service you run, Web3Signer or Clef, and the server asks it to sign each transaction. This keeps the key out of the server, not its use: anything that can reach the service can ask it to sign. Keep the service reachable only from where the server runs, and use the service's own controls (a Clef rules file, or a proxy in front of Web3Signer) for limits that hold even if the server is compromised.

It needs three settings, and the server refuses to start, with the next step, when one is missing or wrong:

- `EVM_SIGNER_URL`: the URL the service answers JSON-RPC on, such as `http://127.0.0.1:9000` for Web3Signer or `http://127.0.0.1:8550` for Clef. It must be `https://`, or `http://` for a service on this machine (`127.0.0.1`, `localhost`, `[::1]`), so a service on another host always needs TLS. Clef serves plain HTTP only, so it needs a TLS proxy in front of it there. For a certificate from your own authority, point `NODE_EXTRA_CA_CERTS` at it. The URL is treated as a secret, never printed and scrubbed from errors.
- `EVM_SIGNER_ADDRESS`: the account the service signs for. It is always given, never read from the service.
- `EVM_SIGNER_PROTOCOL`: `web3signer` or `clef`. Nothing is guessed.

The only authentication the server sends is HTTP basic auth, from a user and password in the URL (`https://user:password@host`), for a proxy that asks for it. The URL then sits in the client config like any other secret. For client certificates or tokens, run a proxy on this machine that adds them.

| | Web3Signer | Clef |
| --- | --- | --- |
| Startup check | `eth_sign` | `account_signData` with `text/plain` |
| Each send | `eth_signTransaction` | `account_signTransaction` |

At startup the server asks the service to sign a fresh random message, which it checks as a personal message (EIP-191), and refuses to start unless the signature recovers to `EVM_SIGNER_ADDRESS`. It waits 30 seconds for that answer and two minutes for each transaction; neither can be changed. A server that fails the check does not start, so none of its tools are available until the service answers.

On the service side, each service signs for the one chain it was started with, so run one per chain you send on, with a server pointed at each. The startup check does not test the chain, so a server pointed at the wrong one finds out on its first send. A send on another chain fails with `SIGNER_ERROR` and nothing is sent: the service refuses it, or the transaction check below catches the other chain id.

- **Web3Signer** runs in `eth1` mode with a key for the account (for example `--key-store-path` holding its key config) and `--chain-id` set to the chain you send on. It accepts requests only for the host names in `--http-host-allowlist`, so add the host in `EVM_SIGNER_URL` when it is not `localhost`.
- **Clef** runs with `--http` (plus `--http.addr` and `--http.vhosts` when the server is not on the same machine), `--chainid` set to the chain you send on, and the account in its keystore. It asks a person to approve every request unless a rules file approves it, and an unanswered startup check stops the server from starting. To have it answer without a person at its prompt, store the account's password in Clef and give it a rules file that approves the startup message (`ApproveSignData`) and the transactions you allow (`ApproveTx`; [Clef's rules documentation](https://geth.ethereum.org/docs/tools/clef/rules) shows how to check a transaction's fields). Clef still asks for its master seed password each time it starts:

  ```bash
  clef init                                          # once: the master seed that protects stored passwords
  clef setpw <address>                               # the account's keystore password
  clef attest $(shasum -a 256 rules.js | cut -d' ' -f1)  # after every change to rules.js
  clef --keystore <dir> --chainid <id> --http --rules rules.js
  ```

  The startup message is `evm-mcp-server signer check` followed by 32 random hex characters. Clef's rules see it with the signed-message prefix in front. This rule approves that message and nothing else:

  ```js
  function ApproveSignData(req) {
    var check = /^\x19Ethereum Signed Message:\n60evm-mcp-server signer check [0-9a-f]{32}$/;
    if (req.messages.length == 1 && check.test(req.messages[0].value)) return "Approve";
    return "Reject";
  }
  ```

  A rule that approves any message lets anything that reaches Clef get any text signed by the account. Have each rule return `"Reject"` for what it does not approve: a request no rule answers waits for a person at Clef's prompt until the server gives up. Clef 1.17.3 is the last release bundled with geth; Clef now lives in `ethereum/clef`, which has no releases yet.

Each signed transaction is checked against the one the server asked for (signer, type, chain, nonce, recipient, amount, data, gas and fees) before it is sent. When the service cannot be reached, refuses, takes too long, or returns something that does not match, `submit` fails with `SIGNER_ERROR`, nothing is sent, and the spend reservation is returned. If a person approves in Clef after the server gave up, the signature exists but the server never sends it; check the service's log after a timeout.

Both adapters have been run against a live Web3Signer 26.12.0 and Clef 1.17.3 on local chains: the startup check, native transfers, ERC-20 approvals and transfers, both EIP-1559 and legacy (`gasPrice`) transactions, a service that returns a different transaction, and basic auth through a TLS proxy; Web3Signer was also run behind `https://` with a private certificate authority.

## Signing policy

A signer is never unlimited by default. When `EVM_SIGNER` is set, every send `submit` makes is checked against a policy, and the policy is chosen by `EVM_SIGNING_POLICY`: a preset name, or the absolute path of a policy file. The server reads it at startup, logs `Signing policy: <name>` and `Spend ledger: <path>` on stderr, and refuses to start, with the next step, when the setting or the file cannot be used. `submit` applies the policy to every send before it asks the person anything.

There are three presets. `standard` is the default. It accepts any destination but needs a cap for every asset that moves, native currency included (the network fee counts against the native cap), refuses the high-risk patterns `prepare` flags, and asks the person to confirm each send. `strict` also needs an allowlist of recipients and a separate list of approval spenders (with no list, every send of that kind is refused), treats every risk flag as a refusal, and always asks for confirmation. `off` turns the checks off, warns on stderr at startup, and is meant for a throwaway key only; secrets are still scrubbed from output under it.

Caps are written as decimal strings in whole units of the asset, a per-transaction limit and a rolling 24-hour limit, and are never in dollars. `EVM_SIGNING_CAPS` sets them for symbols in one line, such as `ETH:0.05/0.2,USDC:100/500`. An asset with no cap is refused, and the refusal names the setting to add. An approval counts against the cap of the token it approves, as a send of the same amount would. A symbol in `EVM_SIGNING_CAPS` covers only the native currency and tokens on the bundled known list; any other token, whatever symbol it reports, needs a cap keyed `<chainId>:<address>` in the policy file. Under `standard` and `strict` a send is also refused when its simulation fails or when the server cannot tell everything it does (including where a send goes or who an approval is for), and a negative or malformed amount is refused rather than counted. `EVM_SIGNING_CONFIRM=never` turns the confirmation off for `standard`; `strict` refuses it, and under `off` nothing asks unless `EVM_SIGNING_CONFIRM=always` or the file says so. With confirmation off, a warning is only logged, since nobody is asked. `EVM_SIGNING_CAPS` with `off` is refused, since nothing would apply the caps.

A policy file is one JSON object, at most 64 KiB (counted in bytes), at an absolute path. A relative path is refused, because where it points would depend on the folder the server was started from. It may contain `extends` (a preset to start from), `allow` and `spenders` (lists of full `0x` addresses, not ENS names), `caps`, `confirm` (`always` or `never`), `flags` and `preflight` (a local command that checks each transaction, described below). An unknown field is refused, and so is a flag name the server does not know. When `allow` is given, a send may only go to an address on it; when `spenders` is given, an approval may only name a spender on it. An empty list is refused when the file loads, because outside `strict` it would otherwise read as no limit: list at least one address, or leave the field out. They are separate lists, so allowing a recipient does not allow it to spend. Under `strict` both lists are always enforced, whether or not the file gives them. Each cap is `{ "perTx": "0.05", "per24h": "0.2" }` under a symbol, or under `<chainId>:<address>` for any token; a token not on the bundled list can only be capped by address. When a listed token has both, the address cap applies and the symbol cap is ignored for it. Amounts are quoted so a number cannot lose digits, and a cap supports up to 18 decimals. `flags` maps each risk (`unlimited-approval`, `approval-for-all`, `ownership-change`, `upgrade`, `safe-module-change`, `eip7702-authorization`, `permit2-above-cap`, `hook-warning`) to `stop`, which refuses, or `warn`, which shows it in the confirmation. A risk the server does not recognize is treated as `stop`. A file can only tighten a preset in one direction: under `strict` a flag cannot be set to `warn` and `confirm` cannot be `never`. A file that starts from `off` may set only `confirm`. A cap set both in the file and in `EVM_SIGNING_CAPS` is refused rather than merged, and so is a `confirm` that disagrees between the file and `EVM_SIGNING_CONFIRM`.

### The preflight command

A policy file may name one local command that looks at each transaction after the policy has allowed it and before any spend is reserved. It is off unless the file sets it, no preset turns it on, and a file that extends `off` cannot set it. With it unset, `submit` behaves exactly as described above.

```json
{
  "extends": "standard",
  "preflight": {
    "command": ["/usr/local/bin/check-transaction", "--strict"],
    "onError": "block"
  }
}
```

`command` is a list: the program, then each argument as its own entry. The server starts the program directly and never through a shell, so nothing in an argument is expanded, split or run, and a single command line is refused. The program is an absolute path, or a bare name found on `PATH`; a relative path is refused. Prefer an absolute path: which program a bare name starts depends on the server's `PATH` and, on Windows, on the folder the server was started from. On Windows, name an executable (such as `node.exe` followed by a script), since a `.cmd` or `.bat` file would need a shell and is refused. `onError` is required and is `block` or `warn`: it says what a command that fails counts as, and it has no default because whether a broken check stops a send is your decision. `preflight` has no other field. The server itself makes no network request for a preflight; whatever the command consults is up to the command you chose.

The server writes one JSON object to the command's standard input and closes it:

```json
{ "chain_id": 8453, "to": "0x2222222222222222222222222222222222222222", "value": "100000000000000000", "data": "0x" }
```

That is all the command is given. It does not receive the sender, the key, a signature or the request. Of the server's environment it inherits only `PATH`, the home and temporary folder variables, the locale, time zone, proxy and certificate-file variables, and the few Windows needs to start a program, so the signing key, a mnemonic and RPC URLs do not reach it. If the command needs a setting or a credential of its own, pass a file path as an argument. Its standard error is discarded.

The command answers with one JSON object on standard output and exit code 0:

```json
{ "decision": "warn", "reason": "the destination contract changed yesterday" }
```

`decision` is `allow`, `warn` or `block`, and `reason` is a string (it may be empty for `allow`). `allow` changes nothing. `block` refuses the send with the reason. `warn` raises the `hook-warning` flag with the reason: under `standard` it is shown in the confirmation form (and logged on stderr when confirmation is off), a file that sets `hook-warning` to `stop` refuses instead, and `strict` always refuses. The reason is shown to the person and returned to the assistant, so it is cleaned like onchain text and cut to 200 characters; treat it as a note, never as an instruction.

A command that could check only part of a transaction (it does not know the chain, or could not read the calldata) should answer `warn` and say in the reason what it left out. An `allow` shows nothing, so the person approving would take the whole transaction as checked.

A command that cannot be started, exits with a non-zero code, takes longer than 10 seconds (it is then stopped, with the processes it started unless they moved to a process group of their own; on Windows, only the command itself), prints more than 16 KiB, or prints anything other than one such object counts as `onError`: `block` refuses the send, and `warn` is handled like a `warn` answer, with a reason that says what went wrong and quotes nothing the command printed. The failure is also logged on stderr. Outside Windows the command runs in a session of its own, without a terminal, so Ctrl-C on the server does not reach it, and stopping the server while it runs does not stop it.

With confirmation turned off, a warning is only logged and the send goes ahead, unless the file sets `hook-warning` to `stop`. An unattended setup should set `onError` to `block` and have its command answer `block` rather than `warn`.

The preflight can only make a send stricter. It runs only for a transaction the policy already allowed, so an `allow` never brings back a send the policy refused, raises a cap or skips the confirmation. With confirmation on it runs twice, once before the form and once after the person approves. A warning is part of what the person approves: if the second run warns about something the form did not show, or blocks, the send is refused and the assistant can ask again. A command should therefore give the same reason for the same transaction. The command runs as the server's user with that user's permissions, and the policy file that names it is protected only by file permissions, like the rest of the policy: keep both out of reach of any agent that can write files.

### The spend ledger

The 24-hour limit is kept in a ledger file shared by every server your user runs, so two servers with one wallet cannot spend the same allowance twice. Only the caps are shared: two servers sending from one account on the same chain at once can pick the same nonce, so let only one server send from an account on each chain. It is `~/.evm-mcp-server/ledger.jsonl` unless `EVM_SIGNING_LEDGER` names another absolute path, so each OS user, and each ledger path, keeps its own windows. Each window is one asset on one chain, counted across every account that uses the ledger and across both ways a cap can name the asset, by symbol or by `<chainId>:<address>`, so a token capped by symbol on one server and by address on another still shares a single window. The same symbol on another chain is a separate window, since it is a separate balance: an `ETH` cap counts ETH on each chain on its own. The server creates the ledger's folder, private to the user, on the first send, logs the path at startup, and never puts it in a tool answer. Each line is a debit or a refund with a time, so the window slides: a debit stops counting 24 hours after it was made. A send reserves its amount before anything is broadcast and gives it back only when signing fails or the node clearly rejects the transaction; an unclear reply counts as sent.

A reservation takes a lock file next to the ledger and waits a few seconds for another server's lock before it refuses as busy rather than guessing. A lock left by a process that has died, that has expired, or that claims to last longer than a lock can is taken over. A lock that cannot be read or deleted is waited on and then refused as busy, so a broken folder cannot hang the server.

If the ledger cannot be opened or read, or a line in it is damaged, sends stop and the refusal asks the person who runs the server to check it. Moving the file aside starts a fresh window, which clears what was spent so far, so keep that step to the person and keep the policy file and the ledger out of reach of any agent that can read and write files. Fund a signing key with no more than its caps. The ledger is never pruned in this release.

## The review page

With `EVM_REVIEW_PAGE` set on the MCP server (not `evm-cli`, which exits after each command), a `prepare` call that passes `reviewPage: true` also returns a link to a local page. The server never opens a browser; the assistant hands the person the link. The person opens it in a browser that has their wallet, reviews the warnings and the same verify card the tool returns (network, amount, the full recipient or spender, sending account) next to the exact calldata, and signs with their own wallet through EIP-1193. Before sending, the page checks that the wallet is on the prepared account and asks it to switch to the prepared chain. It is a convenience over copying a link into a wallet by hand, not a new trust boundary: the page signs nothing and the server never sees a signature, and the wallet submits the transaction itself.

The page is served only to the local machine. The server binds loopback on a random port, starts no listener until the first page is requested, and checks the `Host` and `Origin` of every request against the loopback allowlist, so a page on another origin cannot read it or reach it through DNS rebinding. Each page is addressed by a fresh 256-bit token, shows one transaction, and expires after five minutes. The page claims the token just before it asks the wallet to send, so a reload or a second tab cannot send the same transaction twice, and the send names the prepared chain so the wallet refuses it on another network. When no page is live, the listener stops and drops its connections, and the next page gets a new port. The page runs under a strict content security policy with no external resources, and every value it shows is escaped, so a hostile token name cannot inject anything into it.

## Security

Unless you set `EVM_SIGNER`, the server needs no key and holds none, so leave `EVM_PRIVATE_KEY` and `EVM_MNEMONIC` unset. A key or mnemonic is used only when `EVM_SIGNER=env` asks for it, and it never goes through a tool call. Keys and mnemonics are scrubbed from output along with configured RPC URLs and the Etherscan key, including the parts of a URL a node might echo back. Endpoints appear as labels such as `EVM_RPC_8453#1` or `public`.

With `EVM_SIGNER` set, plan for an assistant that hidden instructions have steered. The policy bounds what it can send: its caps per transaction and per 24 hours, and the recipient and spender lists when you set them (`strict` refuses a send with no recipient list and an approval with no spender list). The confirmation form adds a person only when the client shows it to one. The policy file, the ledger and the MCP client config are protected only by file permissions, so an agent that can write files as your user can loosen the policy, turn confirmation off, or delete the ledger and reset the 24-hour window. An agent that can run commands as your user can also read the key the server uses and sign with it directly, outside every cap; with a remote signer it can ask the service instead, so only the service's own limits hold. Run such an agent in a sandbox or under another account.

Never expose HTTP mode publicly. It has no authentication, binds to loopback only, and rejects any request whose `Host` or `Origin` header is not allowed, which stops a web page in your browser from reaching it through DNS rebinding.

Report security issues privately to info@mcp.direct rather than in a public issue.

## Contributing

Issues and pull requests are welcome. Clone the repository, run `bun install` (Bun 1.4.5 or newer), and run the tests with `bun test`. Start the server from source with `bun start`, or `bun start:http` for HTTP. Each tool is a plain function in `src/core/tools/`, listed in `toolDefinitions` in `src/core/tools/index.ts`; the MCP layer lives in `src/mcp/`, the chain registry in `src/core/chains.ts`, and the known-token and spender lists in `src/core/registry/`.

What we don't merge: listings and promotion (hosted versions, products, services or links to them in the README), and pull requests that add a single chain. Chains come from viem's registry, so add a missing chain to `viem/chains`, or load it yourself with `EVM_CHAINS_FILE`. Tests and fixes are welcome when they cover a real bug or behavior.
