import { type Address, type Hex } from 'viem';
import { privateKeyToAccount, mnemonicToAccount, type HDAccount, type PrivateKeyAccount } from 'viem/accounts';

/**
 * Derives the configured account from EVM_PRIVATE_KEY (hex, with or without 0x) or EVM_MNEMONIC
 * (BIP-39, with EVM_ACCOUNT_INDEX for the HD path, default 0). It stays private to this module and
 * is only used to read the address; nothing in v3 signs with it until the confirmed sending path lands.
 */
const getConfiguredAccount = (): HDAccount | PrivateKeyAccount => {
    const privateKey = process.env.EVM_PRIVATE_KEY;
    const mnemonic = process.env.EVM_MNEMONIC;
    const accountIndexStr = process.env.EVM_ACCOUNT_INDEX || '0';
    const accountIndex = parseInt(accountIndexStr, 10);

    // Validate account index
    if (isNaN(accountIndex) || accountIndex < 0 || !Number.isInteger(accountIndex)) {
        throw new Error(
            `Invalid EVM_ACCOUNT_INDEX: "${accountIndexStr}". Must be a non-negative integer.`
        );
    }

    if (privateKey) {
        // Use private key if provided
        const key = (privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`) as Hex;
        return privateKeyToAccount(key);
    } else if (mnemonic) {
        // Use mnemonic if provided
        return mnemonicToAccount(mnemonic, { accountIndex });
    } else {
        throw new Error(
            "Neither EVM_PRIVATE_KEY nor EVM_MNEMONIC environment variable is set. " +
            "Configure one of them to use the wallet address.\n" +
            "- EVM_PRIVATE_KEY: Your private key in hex format\n" +
            "- EVM_MNEMONIC: Your 12 or 24 word mnemonic phrase\n" +
            "- EVM_ACCOUNT_INDEX: (Optional) Account index for HD wallet (default: 0)"
        );
    }
};

/**
 * Helper to get wallet address
 */
export const getWalletAddressFromKey = (): Address => {
    const account = getConfiguredAccount();
    return account.address;
};

/**
 * Helper to get configured wallet object
 */
export const getConfiguredWallet = (): { address: Address } => {
    return { address: getWalletAddressFromKey() };
};
