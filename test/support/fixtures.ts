/**
 * Recorded JSON-RPC fixtures. A fixture is one tool call: its arguments, every RPC request it
 * made with the response, every explorer request with its answer, and the tool's output.
 * Replaying serves those responses through a viem custom transport and the explorer fetch seam,
 * so tests exercise the real tool code with no network.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { custom, http, RpcRequestError, type EIP1193RequestFn } from "viem";
import type { ExplorerFetch } from "../../src/core/explorers.js";
import type { TransportProvider } from "../../src/core/services/clients.js";

/** Stands in for the endpoint URL everywhere a fixture would otherwise contain it. */
export const RPC_URL_PLACEHOLDER = "<rpc>";

export interface RecordedError {
  code?: number;
  message: string;
  data?: unknown;
  /** The JSON-RPC body of a request the endpoint rejected, so a replayed error reads the same. */
  body?: Record<string, unknown>;
}

export interface RecordedCall {
  chainId: number;
  method: string;
  params: unknown;
  result?: unknown;
  error?: RecordedError;
}

/** An explorer request and its answer. Recording runs without ETHERSCAN_API_KEY, so no URL carries a key. */
export interface RecordedFetch {
  url: string;
  status: number;
  body: string;
}

export interface ToolFixture {
  description: string;
  recordedAt: string;
  tool: string;
  args: Record<string, unknown>;
  calls: RecordedCall[];
  fetches?: RecordedFetch[];
  output: { isError: boolean; text: string; structuredContent?: unknown };
}

export const TOOL_FIXTURE_DIR = join(import.meta.dir, "../fixtures/tools");

export function loadToolFixtures(dir = TOOL_FIXTURE_DIR): Array<{ file: string; fixture: ToolFixture }> {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()
    .map((file) => ({ file, fixture: JSON.parse(readFileSync(join(dir, file), "utf8")) as ToolFixture }));
}

function callKey(chainId: number, method: string, params: unknown): string {
  return `${chainId} ${method} ${JSON.stringify(params ?? [])}`;
}

/** Thrown when code under test makes an RPC request the fixture did not record. */
export class UnrecordedCallError extends Error {}

function replayError(error: RecordedError): Error {
  if (error.body && error.code !== undefined) {
    return new RpcRequestError({
      body: error.body,
      error: { code: error.code, message: error.message, data: error.data },
      url: RPC_URL_PLACEHOLDER,
    });
  }
  return Object.assign(new Error(error.message), { code: error.code });
}

/**
 * Serves recorded responses. Identical requests are answered in recording order, so a value
 * that changed between two calls (a block number, a nonce) replays faithfully. `unused()` lists
 * recorded calls nobody asked for, so a fixture cannot quietly go stale.
 */
export function replayProvider(calls: RecordedCall[]): { provider: TransportProvider; unused: () => string[] } {
  const queues = new Map<string, RecordedCall[]>();
  for (const call of calls) {
    const key = callKey(call.chainId, call.method, call.params);
    queues.set(key, [...(queues.get(key) ?? []), call]);
  }
  const provider: TransportProvider = (_endpoints, chainId) =>
    custom({
      async request({ method, params }) {
        const call = queues.get(callKey(chainId, method, params))?.shift();
        if (!call) {
          throw new UnrecordedCallError(
            `No recorded response for ${method} on chain ${chainId} with params ${JSON.stringify(params ?? [])}. Re-record the fixture.`
          );
        }
        if (call.error) throw replayError(call.error);
        return call.result;
      },
    }, { retryCount: 0 });
  const unused = () => [...queues.entries()].flatMap(([key, queue]) => queue.map(() => key));
  return { provider, unused };
}

function parseRequestBody(error: unknown): Record<string, unknown> | undefined {
  const meta = (error as { metaMessages?: string[] }).metaMessages ?? [];
  const line = meta.find((m) => m.startsWith("Request body: "));
  if (!line) return undefined;
  try {
    return JSON.parse(line.slice("Request body: ".length));
  } catch {
    return undefined;
  }
}

/**
 * Wraps live HTTP and keeps every request and response. Every endpoint URL it is handed is
 * remembered, and `scrub` replaces those URLs with RPC_URL_PLACEHOLDER, so a keyed URL cannot
 * leak into a fixture through a recorded error or a tool's output.
 */
export function recordingProvider(urlOverride?: string): {
  provider: TransportProvider;
  calls: RecordedCall[];
  scrub: (text: string) => string;
} {
  const calls: RecordedCall[] = [];
  const urls = new Set<string>();
  if (urlOverride) urls.add(urlOverride);

  const scrub = (text: string): string => {
    let out = text;
    for (const url of [...urls].sort((a, b) => b.length - a.length)) {
      out = out.split(url).join(RPC_URL_PLACEHOLDER);
      const { host, pathname } = new URL(url);
      if (pathname.length > 1) out = out.split(`${host}${pathname}`).join(RPC_URL_PLACEHOLDER);
    }
    return out;
  };

  const provider: TransportProvider = (endpoints, chainId) => {
    for (const endpoint of endpoints) urls.add(endpoint.url);
    const url = urlOverride ?? endpoints[0].url;
    let inner: { request: EIP1193RequestFn } | undefined;
    return custom({
      async request({ method, params }) {
        inner ??= http(url, { batch: false, retryCount: 0 })({ chain: undefined });
        try {
          const result = await inner.request({ method, params } as never);
          calls.push({ chainId, method, params: params ?? [], result });
          return result;
        } catch (error) {
          const err = error as { code?: number; data?: unknown; details?: string; message?: string };
          const body = parseRequestBody(error);
          calls.push({
            chainId,
            method,
            params: params ?? [],
            error: {
              code: err.code,
              message: scrub(body ? err.details ?? "" : err.message ?? String(error)),
              ...(err.data !== undefined ? { data: err.data } : {}),
              ...(body ? { body } : {}),
            },
          });
          throw body && err.code !== undefined
            ? new RpcRequestError({ body, error: { code: err.code, message: err.details ?? "", data: err.data }, url: RPC_URL_PLACEHOLDER })
            : error;
        }
      },
    }, { retryCount: 0 });
  };
  return { provider, calls, scrub };
}

/** An explorer fetch that answers from recorded requests, each at most once, and fails on any other. */
export function replayFetch(fetches: RecordedFetch[] = []): { fetch: ExplorerFetch; unused: () => string[] } {
  const pending = [...fetches];
  return {
    fetch: async (url) => {
      const index = pending.findIndex((entry) => entry.url === url);
      if (index < 0) throw new UnrecordedCallError(`No recorded explorer answer for ${url}`);
      const [entry] = pending.splice(index, 1);
      return new Response(entry.body, { status: entry.status });
    },
    unused: () => pending.map((entry) => entry.url),
  };
}

/** An explorer fetch that goes to the network and records each answer. */
export function recordingFetch(): { fetch: ExplorerFetch; fetches: RecordedFetch[] } {
  const fetches: RecordedFetch[] = [];
  return {
    fetches,
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      const body = await response.text();
      fetches.push({ url, status: response.status, body });
      return new Response(body, { status: response.status });
    },
  };
}
