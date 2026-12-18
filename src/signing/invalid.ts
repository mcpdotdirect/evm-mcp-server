import { EvmError } from "../core/errors.js";

/** A signing setting that cannot be used. `detail` says what is wrong without quoting the value, `next` what to do. */
export function invalid(detail: string, next: string): EvmError {
  return new EvmError("SIGNER_CONFIG_INVALID", detail, next);
}
