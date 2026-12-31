## [3.1.1](https://github.com/mcpdotdirect/evm-mcp-server/compare/v3.1.0...v3.1.1) (2026-12-31)

**A server whose key does not match its `EVM_SIGNER_ADDRESS` now stops at startup.** This concerns you only if you use `EVM_SIGNER=env` and have set `EVM_SIGNER_ADDRESS`. In 3.1.0 that setting was ignored with a key from the environment, and the server signed with whatever key it was given.

If the server no longer starts after you update and says "The key in the environment is not for EVM_SIGNER_ADDRESS", change one of these in your app's config:

* If the address is the account you want, set `EVM_PRIVATE_KEY`, or `EVM_MNEMONIC` and `EVM_ACCOUNT_INDEX`, to the key for that account.
* If the key is the one you want, correct `EVM_SIGNER_ADDRESS` or remove it.

An `EVM_SIGNER_ADDRESS` that is not a valid address stops the server too. If you leave it unset, nothing changes.

### Fixes

* When your own preflight command runs past its time limit, the processes it started are now stopped with it, unless they moved to a process group of their own. Before, only the command was stopped and the rest kept running. On Windows still only the command is stopped.
* Outside Windows, a preflight command no longer receives Ctrl-C from the terminal the server runs in. Stopping the server while the command runs does not stop the command.
* If the system refuses to stop a preflight command, the server treats it as failed, where before it could run into a stack overflow.
* The message for a token with no known name that goes over a limit reads as a proper sentence.

### Documentation

* The keychain that holds keystore passwords has now been run on Debian 13 (arm64) as well as macOS. It has not been run on Windows yet.
* If your preflight command could only check part of a transaction, have it answer `warn`. The [reference](https://github.com/mcpdotdirect/evm-mcp-server/blob/v3.1.1/docs/reference.md#the-preflight-command) explains why.

### Upgrading

Change the version in your app's config to `@mcpdotdirect/evm-mcp-server@3.1.1`.
