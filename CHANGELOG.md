## [3.1.1](https://github.com/mcpdotdirect/evm-mcp-server/compare/v3.1.0...v3.1.1) (2026-12-31)

### Bug Fixes

* **signing:** make a refusal over a cap read as a sentence for an unnamed token ([6869c85](https://github.com/mcpdotdirect/evm-mcp-server/commit/6869c85aa791c9f9e7a4bf6d9320e3189aa0a34f))
* **signing:** stop at startup when the key is not for EVM_SIGNER_ADDRESS ([69dac30](https://github.com/mcpdotdirect/evm-mcp-server/commit/69dac3096ef7cd5533d9b19a220ef2b4c77b275b))
* **signing:** stop what a preflight command started when it is stopped ([e0a27d8](https://github.com/mcpdotdirect/evm-mcp-server/commit/e0a27d8c61ffdb0d30d4cc15b83332638a5d0fc8))

# [3.1.0](https://github.com/mcpdotdirect/evm-mcp-server/compare/v3.0.0...v3.1.0) (2026-12-29)

### Bug Fixes

* **prepare:** price a chain without EIP-1559 by gasPrice ([3327a87](https://github.com/mcpdotdirect/evm-mcp-server/commit/3327a876f460a0dd9ba889924462b659632670fd))
* **signing:** give a root URL example for a remote signer URL that does not parse ([7272093](https://github.com/mcpdotdirect/evm-mcp-server/commit/7272093fa8e180e2a7b98940d0eb013c536a39e3))
* **signing:** key spend windows by canonical identity, not the matched cap key ([432ca8f](https://github.com/mcpdotdirect/evm-mcp-server/commit/432ca8fdf7c7f8b8ef302a83deb39b4dbe736997))
* **signing:** let an address cap beat a symbol cap for a listed token ([2c2380e](https://github.com/mcpdotdirect/evm-mcp-server/commit/2c2380e9b244e70fb5fecbe17b4b3e872177a44a))
* **submit:** keep the reservation when a node refusal follows an RPC failover ([bdfe167](https://github.com/mcpdotdirect/evm-mcp-server/commit/bdfe167149b70876180afb8214fa27723ba44199))

### Features

* **cli:** add evm-cli wallet ([2697ae3](https://github.com/mcpdotdirect/evm-mcp-server/commit/2697ae3ceed2504c6a41d7db60afaaaa85af995c))
* **mcp:** add the submit tool for transfers and approvals ([29951d3](https://github.com/mcpdotdirect/evm-mcp-server/commit/29951d3bb0a212732de210a82b29ee516c2999d2))
* **mcp:** seal and single-use confirmation state ([4dcbb8d](https://github.com/mcpdotdirect/evm-mcp-server/commit/4dcbb8d3f06c11ecf6aa738fdd081282616de43d)), references [#40](https://github.com/mcpdotdirect/evm-mcp-server/issues/40)
* **signing:** add a remote signer for Web3Signer and Clef ([dbd0569](https://github.com/mcpdotdirect/evm-mcp-server/commit/dbd0569bce29da0f0ec468c6a3c22f0ff7dbb31a))
* **signing:** add a signer interface and the env backend ([1cbb528](https://github.com/mcpdotdirect/evm-mcp-server/commit/1cbb528a66bf301fe51b735384678527efce1ac5))
* **signing:** add an opt-in preflight command to the signing policy ([7cb3de1](https://github.com/mcpdotdirect/evm-mcp-server/commit/7cb3de110b0b0fca540b441df95b04213d7093ba)), references [#43](https://github.com/mcpdotdirect/evm-mcp-server/issues/43)
* **signing:** add signing policy presets and a spend ledger ([e94c062](https://github.com/mcpdotdirect/evm-mcp-server/commit/e94c062ea5706778133e5990e8c9b5013efc9369))
* **signing:** add the keystore signer ([6a1e8ea](https://github.com/mcpdotdirect/evm-mcp-server/commit/6a1e8ea29a818b2aba493651b1ac9bd8599e2293))

# [3.0.0](https://github.com/mcpdotdirect/evm-mcp-server/compare/v2.0.5...v3.0.0) (2026-12-17)

* feat!: add the explain_tx tool and retire the last v2 tools ([36259c8](https://github.com/mcpdotdirect/evm-mcp-server/commit/36259c87075ad623aebc20aa329f8aa9f7c4f2fd))
* feat!: add the balances tool for native, ERC-20 and NFT holdings ([5d491d0](https://github.com/mcpdotdirect/evm-mcp-server/commit/5d491d06a28dd032028cba099d65073d22e679d8))
* feat!: add the inspect and token tools ([669db4d](https://github.com/mcpdotdirect/evm-mcp-server/commit/669db4d84ff34c7752cd50286e0a7916fa311496))
* feat!: add the read tool for view calls by name or signature ([f30c708](https://github.com/mcpdotdirect/evm-mcp-server/commit/f30c708367fe2c1c6800438419bdb0698e98e3b4))
* feat!: add the source tool for verified contract code ([0900c23](https://github.com/mcpdotdirect/evm-mcp-server/commit/0900c232b4d333f10705251ec0026f8751bf9815))
* feat!: add the 3.0 output contract and the chains tool ([f313b64](https://github.com/mcpdotdirect/evm-mcp-server/commit/f313b64705bae757dc9249193e21bd0ac7c39114))
* feat!: move to MCP SDK v2 with stateless HTTP ([46d2123](https://github.com/mcpdotdirect/evm-mcp-server/commit/46d2123698c8abb0baf8062ef6bda23687958143))
* feat!: remove the unconfirmed signing tools, seven prompts and logging ([fb8f4ab](https://github.com/mcpdotdirect/evm-mcp-server/commit/fb8f4ab4659893b277fa878f800a80922c04747b))
* chore!: move v3 tooling to TypeScript 7 and Node 22 ([d66fac8](https://github.com/mcpdotdirect/evm-mcp-server/commit/d66fac8f4b825e44aab3fdc32d801f298281cb35))

### Bug Fixes

* accept amounts written with trailing zeros ([0ee7de6](https://github.com/mcpdotdirect/evm-mcp-server/commit/0ee7de6fde22a86ea58573fd7f3ad2df8a42b2f8))
* close RPC secret leaks in redaction and failover ([5796083](https://github.com/mcpdotdirect/evm-mcp-server/commit/57960838c694fb56c1d766f577b0b7ae626fd141))
* decode explain_tx calldata and reverts by position ([f1682c7](https://github.com/mcpdotdirect/evm-mcp-server/commit/f1682c7f5e05d98d5fae6fbfcdd832b5dfd25730))
* decode prepare's arguments by position and scan raw calldata for token calls ([039274b](https://github.com/mcpdotdirect/evm-mcp-server/commit/039274bba62aff0918b52880fc07b0792d69038f))
* decode read outputs and errors by position ([cb6b105](https://github.com/mcpdotdirect/evm-mcp-server/commit/cb6b105f9e248c43c666012042491a38dc9893c0))
* keep result fields named __proto__ through redaction ([73f12ca](https://github.com/mcpdotdirect/evm-mcp-server/commit/73f12ca8bf8fdc6f893f307c9368c8ac088476a4))
* keep the old names of networks that renamed their token ([4f10596](https://github.com/mcpdotdirect/evm-mcp-server/commit/4f105966ec697c548c42a0e5f260aa6c81491b34))
* make prepare show all of what is signed, from verified names only ([fe2cd5e](https://github.com/mcpdotdirect/evm-mcp-server/commit/fe2cd5eeb5991d6ade085b06ca8391a0440018a5))
* redact node error details before capping them ([92de01a](https://github.com/mcpdotdirect/evm-mcp-server/commit/92de01ac948c0341e26bb9a602a0b7cc95d5732e))
* redact what the ./core tool definitions return ([7faceb7](https://github.com/mcpdotdirect/evm-mcp-server/commit/7faceb7085de1639925b8169e6c89c028d89a761))
* refuse an MCP_PORT that is not a port number ([069570c](https://github.com/mcpdotdirect/evm-mcp-server/commit/069570cb6db4b47f53ecaec3aa037c7b27b0b43a))
* resolve a chain name only to its own network ([697fa9d](https://github.com/mcpdotdirect/evm-mcp-server/commit/697fa9d22e108e4861c8b148ce6f1513b9e55bc5))
* show prepare's signed arguments exactly and flag token calls inside wrappers ([424f51c](https://github.com/mcpdotdirect/evm-mcp-server/commit/424f51cb050076a27f0bd5a75596670f4a8130ab))

### Features

* add an opt-in local review page to sign in a browser wallet ([428adc8](https://github.com/mcpdotdirect/evm-mcp-server/commit/428adc82b5cfa41c25abe2720fb85bbd6f4863d4))
* add evm-cli and the ./core library export ([aeef1d0](https://github.com/mcpdotdirect/evm-mcp-server/commit/aeef1d039c653caee8f1ceb20a7a1d9914dcc257))
* add per-chain RPC overrides with failover and redaction ([b5942a3](https://github.com/mcpdotdirect/evm-mcp-server/commit/b5942a3ace49fb77fefab4b18c498bb784da1f8e))
* add the prepare tool for unsigned transfers, approvals and calls ([24b2604](https://github.com/mcpdotdirect/evm-mcp-server/commit/24b260408a9b293782b2ff525ca3aca8bfc6af43))
* build the chain registry from viem plus a chains file ([df3025d](https://github.com/mcpdotdirect/evm-mcp-server/commit/df3025d2852fa7971d0d31b8dec69e186fe420ba))
* plain-language output for non-technical users ([98e56e7](https://github.com/mcpdotdirect/evm-mcp-server/commit/98e56e79767a95e83b9e74fd17db9ff10cbbb6a4))
* theme the review page in the dark mcp.direct style ([fc40522](https://github.com/mcpdotdirect/evm-mcp-server/commit/fc405228c832594c7757d01546f8bd1407b3b9ca))

### BREAKING CHANGES

* get_balance, get_token_balance, get_allowance,
  get_nft_info and get_erc1155_balance are removed in favour of balances,
  which takes chain and owner. There is no configured-wallet default for
  the owner, and no tool reads EVM_PRIVATE_KEY or EVM_MNEMONIC.
* get_chain_info, get_supported_networks, get_gas_price,
  get_latest_block, get_block and get_wallet_address are replaced by
  chains, which answers with a summary and structuredContent instead of
  JSON text.
* get_contract_abi is removed; source takes chain and
  address in its place.
* get_transaction, get_transaction_receipt and
  wait_for_transaction are removed in favour of explain_tx, which takes
  chain and hash and reports a pending transaction instead of waiting.
* HTTP mode no longer issues sessions (GET and DELETE on
  /mcp answer 405), and a non-loopback MCP_HOST or MCP_ALLOWED_HOSTS entry
  stops the server instead of logging a warning.
* Node.js 22 or later is required.
* read_contract and multicall are removed; read takes
  chain, address and function (or calls) in their place.
* resolve_ens_name and lookup_ens_address are removed;
  inspect covers both.
* write_contract, transfer_native, transfer_erc20, approve_token_spending, sign_message and sign_typed_data are removed, and no setting brings them back. Only analyze_wallet, diagnose_transaction and explore_contract remain as prompts. The MCP logging capability is no longer declared.

## [2.0.5](https://github.com/mcpdotdirect/evm-mcp-server/compare/v2.0.4...v2.0.5) (2026-12-04)


### Bug Fixes

* close the open-wallet and DNS-rebinding exposures ([#45](https://github.com/mcpdotdirect/evm-mcp-server/issues/45)) ([f60c45f](https://github.com/mcpdotdirect/evm-mcp-server/commit/f60c45fe69dfa107b61ba899b82ac196da3dac22))
* reject malformed and rounded transfer amounts ([435ef1f](https://github.com/mcpdotdirect/evm-mcp-server/commit/435ef1f267e5202e34f04c8dc26885d48770fce9))
* return the approval hash instead of failing after broadcast ([0b933c3](https://github.com/mcpdotdirect/evm-mcp-server/commit/0b933c33b4b0512ec644cec7fc106052e0ba6255))
* set multicall3 on both MegaETH chains ([d44ec9c](https://github.com/mcpdotdirect/evm-mcp-server/commit/d44ec9c4411a6796cca67ed23093b61e217c8319))
* validate contract addresses and empty values on signing paths ([2f87b01](https://github.com/mcpdotdirect/evm-mcp-server/commit/2f87b014169129b6f79557fe98670f37d1653649))


### Features

* add MegaETH mainnet and testnet support ([2521432](https://github.com/mcpdotdirect/evm-mcp-server/commit/252143231c802d49851d2d25f152c5c67e256add))



## [2.0.4](https://github.com/mcpdotdirect/evm-mcp-server/compare/v2.0.3...v2.0.4) (2025-11-26)



## [2.0.3](https://github.com/mcpdotdirect/evm-mcp-server/compare/v2.0.2...v2.0.3) (2025-11-26)



## [2.0.2](https://github.com/mcpdotdirect/evm-mcp-server/compare/v2.0.1...v2.0.2) (2025-11-26)



## [2.0.1](https://github.com/mcpdotdirect/evm-mcp-server/compare/v2.0.0...v2.0.1) (2025-11-26)


### Bug Fixes

* critical bug fixes and add message signing capabilities ([8591ac2](https://github.com/mcpdotdirect/evm-mcp-server/commit/8591ac2b87ddaafb5f7d8862a177c452dd740053))


### Features

* add multicall support for batch contract reads ([dd3c354](https://github.com/mcpdotdirect/evm-mcp-server/commit/dd3c354fff315866982fcf85b8c67e6f120f1ef2))



# [2.0.0](https://github.com/mcpdotdirect/evm-mcp-server/compare/v1.2.0...v2.0.0) (2025-11-20)


### Bug Fixes

* add Express back for reliability and improve wallet.ts type safety ([07687b1](https://github.com/mcpdotdirect/evm-mcp-server/commit/07687b1f2f74ad05b4919e0d1342957665943188))
* add production hardening for security and reliability ([b02dad9](https://github.com/mcpdotdirect/evm-mcp-server/commit/b02dad95a15628debc8ec129aee297d951f36fc0))


### Features

* add `write_contract` tool and `interact_with_contract` prompt for safe contract interaction. ([8cee62f](https://github.com/mcpdotdirect/evm-mcp-server/commit/8cee62f8ba8b2461153623473847c480624ebf93))
* Add flexible wallet configuration supporting private key or mnemonic phrase, centralize wallet logic, and update documentation. ([9e2a0ac](https://github.com/mcpdotdirect/evm-mcp-server/commit/9e2a0ac103ad20e42ac14c405ab8c7acad8e78d7))
* enhance prompt content and structure for token transfers, transaction diagnosis, and wallet analysis ([554ac8c](https://github.com/mcpdotdirect/evm-mcp-server/commit/554ac8ce2cd90fe4bead6aa9b7c51a9e9bd0bebc))
* Refactor ABI fetching to use a unified Etherscan v2 API and enhance transaction prompts with detailed, safety-focused instructions. ([3b7bac3](https://github.com/mcpdotdirect/evm-mcp-server/commit/3b7bac33ca3852d93a6829a3b5f2524789efe7ed))
* replace generic EVM prompts with new task-oriented workflows for transfers, diagnostics, wallet analysis, and approvals, and add an ABI service. ([1e1d879](https://github.com/mcpdotdirect/evm-mcp-server/commit/1e1d8799394e4903548dae7ead47896851235fe8))
* Update MCP SDK, configure server capabilities, and bump server version to 2.0.0. ([25ab4d9](https://github.com/mcpdotdirect/evm-mcp-server/commit/25ab4d9d516298c0847968759fbe814283735945))
* updated docs ([796245b](https://github.com/mcpdotdirect/evm-mcp-server/commit/796245bb7fea9a38fdd2b83cdb0702fc6b506c32))



# [1.2.0](https://github.com/mcpdotdirect/evm-mcp-server/compare/v1.1.3...v1.2.0) (2025-05-23)


### Features

* add Filecoin Calibration network to chains and update mappings ([9790118](https://github.com/mcpdotdirect/evm-mcp-server/commit/97901181139a8574f688179864331777c7fda422))



## [1.1.3](https://github.com/mcpdotdirect/evm-mcp-server/compare/v1.1.2...v1.1.3) (2025-03-22)



## [1.1.2](https://github.com/mcpdotdirect/evm-mcp-server/compare/v1.1.1...v1.1.2) (2025-03-22)



## [1.1.1](https://github.com/mcpdotdirect/evm-mcp-server/compare/v1.1.0...v1.1.1) (2025-03-22)


### Bug Fixes

* fixed naming of github secret ([4300dad](https://github.com/mcpdotdirect/evm-mcp-server/commit/4300dad343dc696c9e345d9b18e37bbb481db961))



# [1.1.0](https://github.com/mcpdotdirect/evm-mcp-server/compare/db4d20f0aeb0b34f67b4be3b38c6bb662682bfb6...v1.1.0) (2025-03-22)


### Bug Fixes

* fixed tools names to be callable by Cursor ([3938549](https://github.com/mcpdotdirect/evm-mcp-server/commit/3938549381d2b1abb406d25ccda365a53ef3555d))
* following standard naming, fixed SSE server ([b20a12d](https://github.com/mcpdotdirect/evm-mcp-server/commit/b20a12d81c25a262389bd8781d73095ec69d265b))


### Features

* add Lumia mainnet and testnet support in chains.ts and update README ([ee55fa7](https://github.com/mcpdotdirect/evm-mcp-server/commit/ee55fa750d4759d5d4e7254ce811f62a4fd5c6e9))
* adding ENS support ([4f19f12](https://github.com/mcpdotdirect/evm-mcp-server/commit/4f19f12c0df163fbade10f2334f2690d735831ea))
* adding get_address_from_private_key tool ([befc357](https://github.com/mcpdotdirect/evm-mcp-server/commit/befc35769dd21cfa031c084115ea59eeeecbf5b4))
* implemented v0 of EVM MCP server, needs testing ([db4d20f](https://github.com/mcpdotdirect/evm-mcp-server/commit/db4d20f0aeb0b34f67b4be3b38c6bb662682bfb6))
* npm public release ([df6d52d](https://github.com/mcpdotdirect/evm-mcp-server/commit/df6d52db01e0b290f0da7ea1a087243484ce4e5c))



