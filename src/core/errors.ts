/**
 * Errors that name the next step. Every error core raises on purpose carries a stable `code`
 * an agent can branch on and a `next` action it can take, and its message ends with that action.
 */
export type EvmErrorCode = "CHAIN_UNKNOWN" | "CHAIN_CONFIG_INVALID" | "RPC_CONFIG_INVALID";

export class EvmError extends Error {
  readonly code: EvmErrorCode;
  readonly next: string;

  constructor(code: EvmErrorCode, message: string, next: string) {
    super(`${message}. ${next}`);
    this.name = "EvmError";
    this.code = code;
    this.next = next;
  }
}
