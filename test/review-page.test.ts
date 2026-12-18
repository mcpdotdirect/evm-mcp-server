/**
 * The optional local review page: the loopback server's rendering, its Host and Origin guard,
 * one-time and expiring tokens, HTML escaping of onchain text, and prepare's opt-in integration.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Agent, get as httpGet } from "node:http";
import { erc20Abi } from "viem";
import { setExplorerFetch } from "../src/core/explorers.js";
import { setReviewPageProvider, type ReviewPageRequest } from "../src/core/review-page.js";
import { setTransportProvider } from "../src/core/services/clients.js";
import { prepareTool } from "../src/core/tools/prepare.js";
import { createReviewPageServer, type ReviewPageServer } from "../src/mcp/review-page.js";
import { fakeChain } from "./support/fake-chain.js";
import { fakeExplorer } from "./support/fake-explorer.js";
import { httpRequest, rawHttpStatus } from "./helpers.js";

const FROM = "0x1111111111111111111111111111111111111111";
const TO = "0x2222222222222222222222222222222222222222";

const sample: ReviewPageRequest = {
  network: "Ethereum",
  chainId: 1,
  from: FROM,
  to: TO,
  data: "0x",
  value: "250000000000000000",
  effect: "send 0.25 ETH to 0x222222...2222",
  card: "0.25 ETH, to 0x222222...2222",
  warnings: [],
};

describe("review page server", () => {
  let server: ReviewPageServer | undefined;
  afterEach(async () => {
    if (server) await server.close();
    server = undefined;
  });

  async function publish(request: ReviewPageRequest = sample, opts?: { expiryMs?: number }) {
    server = createReviewPageServer(opts);
    const { url } = await server.publish(request);
    const parsed = new URL(url);
    return { url, port: Number(parsed.port), token: parsed.searchParams.get("t")!, path: parsed.pathname + parsed.search };
  }

  test("publishes a loopback URL and serves the card, exact calldata and the EIP-1193 signing path", async () => {
    const { url, port, token, path } = await publish({
      ...sample, data: "0xa9059cbb0000", warnings: ["Warning: check the recipient."],
      counterparty: { label: "Recipient", address: "0x3333333333333333333333333333333333333333" },
    });
    expect(url).toStartWith("http://127.0.0.1:");
    expect(token.length).toBeGreaterThan(20);
    const res = await httpRequest({ port, path });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    const policy = String(res.headers["content-security-policy"]);
    expect(policy).toContain("default-src 'none'");
    expect(policy).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/);
    expect(policy).not.toContain("unsafe-inline");
    expect(res.body).not.toMatch(/<script[^>]+src=|<link|https?:\/\/(?!127\.0\.0\.1)/);
    expect(res.body).toContain("<h1>Review and approve</h1>");
    expect(res.body).toContain("Your wallet should show");
    expect(res.body).toMatch(/<div class="card raw">[\s\S]*Exact transaction[\s\S]*0xa9059cbb0000/);
    expect(res.body).toContain("Warning: check the recipient.");
    expect(res.body).toContain("0xa9059cbb0000");
    expect(res.body).toContain(FROM);
    expect(res.body).toContain(TO);
    expect(res.body).toContain("0x3333333333333333333333333333333333333333");
    // Warnings come before the card.
    expect(res.body.indexOf("Warning: check the recipient.")).toBeLessThan(res.body.indexOf("Your wallet should show"));
    expect(res.body).toContain("eth_requestAccounts");
    expect(res.body).toContain("eth_sendTransaction");
    expect(res.body).toContain("eth_chainId");
  });

  test("a wrong Host is refused (DNS rebinding)", async () => {
    const { port, path } = await publish();
    const res = await httpRequest({ port, path, headers: { Host: "attacker-rebind.example" } });
    expect(res.status).toBe(403);
  });

  test("a cross-origin request is refused", async () => {
    const { port, path } = await publish();
    const res = await httpRequest({ port, path, headers: { Origin: "http://evil.example" } });
    expect(res.status).toBe(403);
  });

  test("a localhost Origin is accepted", async () => {
    const { port, path } = await publish();
    const res = await httpRequest({ port, path, headers: { Origin: "http://localhost:5173" } });
    expect(res.status).toBe(200);
  });

  test("an unknown or missing token shows the no-longer-valid page, not the transaction", async () => {
    const { port } = await publish();
    const res = await httpRequest({ port, path: "/review?t=not-a-real-token" });
    expect(res.status).toBe(410);
    expect(res.body).toContain("no longer valid");
    expect(res.body).not.toContain("eth_sendTransaction");
  });

  test("the token is one-time: once the wallet reports it sent, the page is consumed", async () => {
    const { port, path } = await publish();
    // A second live page keeps the listener up, so the used link can be fetched again.
    await server!.publish(sample);
    expect((await httpRequest({ port, path })).body).toContain("<h1>Review and approve</h1>");
    const done = await httpRequest({ port, method: "POST", path: path.replace("/review", "/done") });
    expect(done.status).toBe(204);
    const after = await httpRequest({ port, path });
    expect(after.body).toContain("no longer valid");
  });

  test("a token can be claimed once, so a reload or a second tab cannot send it again", async () => {
    const { port, path } = await publish();
    await server!.publish(sample);
    const claimPath = path.replace("/review", "/claim");
    expect((await httpRequest({ port, method: "POST", path: claimPath })).status).toBe(204);
    expect((await httpRequest({ port, method: "POST", path: claimPath })).status).toBe(410);
    const reload = await httpRequest({ port, path });
    expect(reload.status).toBe(410);
    expect(reload.body).not.toContain("eth_sendTransaction");
    expect((await httpRequest({ port, method: "POST", path: "/claim?t=unknown" })).status).toBe(410);
  });

  test("after the link is claimed, only a refusal in the wallet offers another try; any other error does not", async () => {
    const { port, path } = await publish();
    const { body } = await httpRequest({ port, path });
    const script = [...body.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map(m => m[1]).at(-1)!;
    const attempt = async (error: { code?: number; message: string }, failAt = "eth_sendTransaction") => {
      const calls: string[] = [];
      const els: Record<string, { textContent: string; className: string; disabled: boolean; removed: boolean; remove(): void; addEventListener(e: string, f: () => unknown): void; run?: () => unknown }> = {};
      const el = (id: string) => (els[id] ??= {
        textContent: id === "tx" ? JSON.stringify({ chainId: 1, network: "Ethereum", from: FROM, to: TO, data: "0x", value: "1", expiresAt: Date.now() + 60_000 }) : "",
        className: "", disabled: false, removed: false,
        remove() { this.removed = true; },
        addEventListener(_e: string, f: () => unknown) { this.run = f; },
      });
      const eth = {
        request: async ({ method }: { method: string }) => {
          calls.push(method);
          if (method === failAt) throw Object.assign(new Error(error.message), { code: error.code });
          if (method === "eth_requestAccounts") return [FROM];
          if (method === "eth_chainId") return "0x1";
          throw new Error(`unexpected ${method}`);
        },
      };
      new Function("document", "window", "location", "fetch", "Date", "BigInt", script)(
        { getElementById: el }, { ethereum: eth }, { search: "?t=x" }, async () => ({ status: 204 }), Date, BigInt,
      );
      await el("go").run!();
      return { status: el("status").textContent, retry: !el("go").removed && !el("go").disabled, last: calls.at(-1) };
    };
    const rejected = await attempt({ code: 4001, message: "User rejected the request." });
    expect(rejected.retry).toBe(true);
    expect(rejected.status).toContain("Nothing was signed");
    const unknown = await attempt({ code: -32603, message: "Internal JSON-RPC error." });
    expect(unknown.retry).toBe(false);
    expect(unknown.status).toContain("may or may not have been sent");
    expect(unknown.status).not.toContain("Nothing was signed");
    expect(unknown.last).toBe("eth_sendTransaction");
    // A failure before the wallet is asked to send cannot have sent anything, so it may try again.
    const early = await attempt({ code: -32002, message: "Request already pending." }, "eth_requestAccounts");
    expect(early.retry).toBe(true);
    expect(early.last).toBe("eth_requestAccounts");
    expect(early.status).toContain("Nothing was signed");
  });

  test("the page claims the link before it asks the wallet to send, and names the chain in the send", async () => {
    const { port, path } = await publish();
    const { body } = await httpRequest({ port, path });
    expect(body.indexOf("'/claim'")).toBeGreaterThan(-1);
    expect(body.indexOf("'/claim'")).toBeLessThan(body.indexOf("eth_sendTransaction"));
    expect(body).toMatch(/chainId: toHexChainId\(tx\.chainId\)/);
  });

  test("the listener stops once the last page is used, and the next publish starts a new one", async () => {
    const { port, path } = await publish();
    await httpRequest({ port, method: "POST", path: path.replace("/review", "/done") });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(httpRequest({ port, path })).rejects.toThrow();
    const again = new URL((await server!.publish(sample)).url);
    const res = await httpRequest({ port: Number(again.port), path: again.pathname + again.search });
    expect(res.body).toContain("<h1>Review and approve</h1>");
  });

  test("stopping also drops a keep-alive connection, so a reused socket cannot reach the server", async () => {
    const { port, path } = await publish();
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const get = () => new Promise<string>((resolve) => {
      httpGet({ port, path, agent, host: "127.0.0.1" }, (res) => { res.resume(); res.on("end", () => resolve(String(res.statusCode))); })
        .on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
    });
    expect(await get()).toBe("200");
    await httpRequest({ port, method: "POST", path: path.replace("/review", "/done") });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await get()).not.toBe("200");
    agent.destroy();
  });

  test("the listener stops once every page has expired", async () => {
    const { port, path } = await publish(sample, { expiryMs: 15 });
    await new Promise((resolve) => setTimeout(resolve, 120));
    await expect(httpRequest({ port, path })).rejects.toThrow();
  });

  test("a used token on one page leaves another live page and the listener up", async () => {
    const first = await publish();
    const second = new URL((await server!.publish(sample)).url);
    await httpRequest({ port: first.port, method: "POST", path: first.path.replace("/review", "/done") });
    const res = await httpRequest({ port: first.port, path: second.pathname + second.search });
    expect(res.body).toContain("<h1>Review and approve</h1>");
  });

  test("a page expires", async () => {
    const { port, path } = await publish(sample, { expiryMs: 15 });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const res = await httpRequest({ port, path });
    expect(res.body).toContain("no longer valid");
  });

  test("onchain text in a warning is HTML-escaped, so it cannot inject markup", async () => {
    const { port, path } = await publish({ ...sample, warnings: ['Warning: a token calling itself "<script>alert(1)</script>".'] });
    const res = await httpRequest({ port, path });
    expect(res.body).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(res.body).not.toContain("<script>alert(1)</script>");
  });

  test("an unknown path is 404", async () => {
    const { port } = await publish();
    const res = await httpRequest({ port, path: "/secrets" });
    expect(res.status).toBe(404);
  });

  test("a malformed request line does not crash the server (new URL would throw on it)", async () => {
    const { port, path } = await publish();
    for (const line of ["GET http://[ HTTP/1.1", "GET // HTTP/1.1"]) {
      const status = await rawHttpStatus(port, `${line}\nHost: 127.0.0.1:${port}\n`);
      expect(status).toBe(404);
    }
    // The server survived every malformed line and still serves a valid request.
    expect((await httpRequest({ port, path })).status).toBe(200);
  });

  test("responses refuse framing", async () => {
    const { port, path } = await publish();
    const res = await httpRequest({ port, path });
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(String(res.headers["content-security-policy"])).toContain("frame-ancestors 'none'");
    const notFound = await httpRequest({ port, path: "/x" });
    expect(String(notFound.headers["content-security-policy"])).toContain("frame-ancestors 'none'");
  });

  test("the page carries an expiry the client checks, so a stale tab refuses to send", async () => {
    const { port, path } = await publish();
    const res = await httpRequest({ port, path });
    expect(res.body).toContain("expiresAt");
    expect(res.body).toContain("This review link expired");
  });

  test("the number of live pages is bounded", async () => {
    server = createReviewPageServer();
    for (let i = 0; i < 16; i++) await server.publish(sample);
    await expect(server.publish(sample)).rejects.toThrow(/too many/);
  });
});

describe("prepare review page integration", () => {
  afterEach(() => {
    setReviewPageProvider();
    setTransportProvider();
    setExplorerFetch();
  });

  test("reviewPage true returns the loopback link when a provider is set", async () => {
    fakeExplorer({});
    fakeChain({ balances: { [FROM]: 10n ** 18n } });
    let captured: ReviewPageRequest | undefined;
    setReviewPageProvider(async (request) => {
      captured = request;
      return { url: "http://127.0.0.1:55555/review?t=abc123" };
    });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: "0.25", reviewPage: true });
    expect(result.summary).toContain("Or review and sign it in a browser wallet at this local page: http://127.0.0.1:55555/review?t=abc123");
    expect((result.data as { handoff: { reviewPage?: string } }).handoff.reviewPage).toBe("http://127.0.0.1:55555/review?t=abc123");
    expect(captured).toMatchObject({
      chainId: 8453, from: FROM, to: TO, data: "0x", value: "250000000000000000", network: "Base",
      counterparty: { label: "Recipient", address: TO },
    });
  });

  test("an approval's page carries the full spender and the warnings, first", async () => {
    const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
    const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
    fakeExplorer({});
    fakeChain({ calls: { [USDC]: { abi: erc20Abi, handle: (name: string) => ({ symbol: "USDC", decimals: 6, approve: true })[name] } } });
    let captured: ReviewPageRequest | undefined;
    setReviewPageProvider(async (request) => {
      captured = request;
      return { url: "http://127.0.0.1:55555/review?t=abc123" };
    });
    await prepareTool.run({ chain: "base", from: FROM, kind: "approve", token: USDC, spender: PERMIT2, amount: "unlimited", confirmUnlimited: true, reviewPage: true });
    expect(captured?.counterparty).toEqual({ label: "Spender", address: PERMIT2 });
    expect(captured?.warnings[0]).toStartWith("Warning: this unlimited approval lets Uniswap Permit2");
  });

  test("reviewPage true without a provider says it is not enabled, and carries no link", async () => {
    fakeExplorer({});
    fakeChain({ balances: { [FROM]: 10n ** 18n } });
    setReviewPageProvider();
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: "0.25", reviewPage: true });
    expect(result.summary).toContain("not available here");
    expect((result.data as { handoff: { reviewPage?: string } }).handoff.reviewPage).toBeUndefined();
  });

  test("without reviewPage, nothing about a review page appears", async () => {
    fakeExplorer({});
    fakeChain({ balances: { [FROM]: 10n ** 18n } });
    setReviewPageProvider(async () => ({ url: "http://127.0.0.1:1/review?t=x" }));
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: "0.25" });
    expect(result.summary).not.toContain("local page");
    expect((result.data as { handoff: { reviewPage?: string } }).handoff.reviewPage).toBeUndefined();
  });

  test("reviewPage is not offered when the check fails, since nothing is prepared to sign", async () => {
    fakeExplorer({});
    fakeChain({ balances: { [FROM]: 0n } });
    let called = false;
    setReviewPageProvider(async () => {
      called = true;
      return { url: "http://127.0.0.1:1/review?t=x" };
    });
    const result = await prepareTool.run({ chain: "base", from: FROM, kind: "transfer", to: TO, amount: "0.25", reviewPage: true });
    expect(result.summary).toContain("Nothing has been signed.");
    expect(called).toBe(false);
    expect((result.data as { handoff?: unknown }).handoff).toBeUndefined();
  });
});
