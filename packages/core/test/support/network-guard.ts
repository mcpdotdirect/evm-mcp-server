/**
 * Preloaded before every test file by the bunfig.toml at the repo root and in each package. Tests must not reach a live network: RPC
 * responses come from recorded fixtures (./fixtures.ts) and explorer calls are
 * mocked. A fetch to a non-loopback host is refused, and the test that made it fails even if
 * the code under test swallowed the error.
 */
import { afterEach } from "bun:test";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const realFetch = globalThis.fetch;
const blocked: string[] = [];

function hostOf(input: Parameters<typeof fetch>[0]): string {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  return new URL(url).hostname;
}

const guardedFetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const host = hostOf(input);
  if (!LOOPBACK.has(host)) {
    blocked.push(host);
    return Promise.reject(new Error(`Live network call to ${host} blocked in tests. Record a fixture instead.`));
  }
  return realFetch(input, init);
}) as typeof fetch;

globalThis.fetch = Object.assign(guardedFetch, realFetch);

/** Lets a test that deliberately probes the guard clear what it tripped. */
export function takeBlockedHosts(): string[] {
  return blocked.splice(0);
}

afterEach(() => {
  const hosts = takeBlockedHosts();
  if (hosts.length) throw new Error(`Test tried to reach the network: ${[...new Set(hosts)].join(", ")}`);
});
