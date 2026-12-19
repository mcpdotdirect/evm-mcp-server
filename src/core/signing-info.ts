/**
 * What `chains` may say about the server's signer: which backend, which account and which policy.
 * The stdio startup sets it when a signer is configured; HTTP never does, so over HTTP `chains`
 * says nothing about signing. It carries no key and no endpoint.
 */
export interface SigningInfo {
  signer: string;
  address: string;
  policy: string;
}

let info: SigningInfo | undefined;

/** Sets the signer a stdio server reports; no argument clears it. */
export function setSigningInfo(next?: SigningInfo): void {
  info = next;
}

/** The signer this server reports, or undefined when it cannot sign. */
export function getSigningInfo(): SigningInfo | undefined {
  return info;
}
