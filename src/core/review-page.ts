/**
 * The seam for the optional local review page. prepare, which lives in core and knows nothing
 * about HTTP, hands a prepared transaction to a provider the transport layer sets; the provider
 * serves a loopback page where the person reviews the same verify card and signs in their own
 * browser wallet. Core never starts a server and never sees a key: with no provider set (the
 * default), prepare simply returns no review link. This mirrors setTransportProvider in
 * services/clients.ts, keeping core pure and offline-capable.
 */

/** Exactly what a review page shows and signs: the verify card, the warnings, and the raw transaction. */
export interface ReviewPageRequest {
  /** The chain's display name, such as "Ethereum". */
  network: string;
  chainId: number;
  /** The prepared sender; the page warns when the connected wallet account differs. */
  from: string;
  to: string;
  /** The exact calldata, 0x for a plain transfer. */
  data: string;
  /** The value in wei, as a decimal string. */
  value: string;
  /** One plain sentence of what the transaction does, without a trailing period. */
  effect: string;
  /** The verify card the summary gives, without a network prefix. */
  card: string;
  /** The full address of whoever receives or may spend the funds, which the card shortens. */
  counterparty?: { label: 'Recipient' | 'Spender'; address: string };
  /** Risks shown before anything else, in plain words. */
  warnings: string[];
}

export type ReviewPageProvider = (request: ReviewPageRequest) => Promise<{ url: string }>;

let reviewPageProvider: ReviewPageProvider | undefined;

/** Sets the provider the transport layer wires in when the operator enables the review page; no argument clears it. */
export function setReviewPageProvider(provider?: ReviewPageProvider): void {
  reviewPageProvider = provider;
}

/** The provider, or undefined when the review page is off, which is the default. */
export function getReviewPageProvider(): ReviewPageProvider | undefined {
  return reviewPageProvider;
}
