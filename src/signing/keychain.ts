import { createRequire } from "node:module";
import { invalid } from "./invalid.js";

/** The service name every keystore password is stored under. The account name is the checksummed address. */
export const KEYCHAIN_SERVICE = "evm-mcp-server";

export type { KeyringModule };

/**
 * The OS keychain: macOS Keychain, the Secret Service on Linux, or Windows Credential Manager.
 * Passwords are stored per address under `KEYCHAIN_SERVICE`.
 */
export interface Keychain {
  /** The password stored for `account`, or null when there is none. Throws when the keychain cannot be read. */
  get(account: string): string | null;
  set(account: string, password: string): void;
}

interface KeyringEntry {
  getPassword(): string | null;
  setPassword(password: string): void;
}
type KeyringModule = { Entry: new (service: string, account: string, options?: { linux?: { store?: string } }) => KeyringEntry };

const loadKeyring = (): KeyringModule => createRequire(import.meta.url)("@napi-rs/keyring") as KeyringModule;

const unavailable = () =>
  invalid(
    "The OS keychain is not available on this machine",
    "Install the server with its optional dependencies (the prebuilt @napi-rs/keyring package), and on Linux run a Secret Service such as gnome-keyring; or set EVM_KEYSTORE_PASSWORD_FILE to a file that holds the password",
  );

/**
 * The OS keychain through the optional prebuilt `@napi-rs/keyring` package. Throws a
 * SIGNER_CONFIG_INVALID refusal when the package is not installed or has no build for this platform.
 * Errors from the keychain itself are replaced by fixed messages, so nothing it returns is quoted.
 */
export function osKeychain(load: () => KeyringModule = loadKeyring): Keychain {
  let keyring: KeyringModule;
  try {
    keyring = load();
  } catch {
    throw unavailable();
  }
  // On Linux only the Secret Service: the package would otherwise fall back to the kernel keyring, which forgets on reboot.
  const entry = (account: string) => {
    try {
      return new keyring.Entry(KEYCHAIN_SERVICE, account, { linux: { store: "secret-service" } });
    } catch {
      throw unavailable();
    }
  };
  return {
    get(account) {
      const item = entry(account);
      try {
        return item.getPassword() ?? null;
      } catch {
        throw invalid("The OS keychain could not be read", "Unlock the keychain and start the server again, or set EVM_KEYSTORE_PASSWORD_FILE to a file that holds the password");
      }
    },
    set(account, password) {
      const item = entry(account);
      try {
        item.setPassword(password);
      } catch {
        throw invalid("The password could not be stored in the OS keychain", "Unlock the keychain and try again, or keep the password in a file and use EVM_KEYSTORE_PASSWORD_FILE");
      }
    },
  };
}
