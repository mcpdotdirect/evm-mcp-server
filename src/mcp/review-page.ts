import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import type { ReviewPageRequest } from "../core/review-page.js";
import { buildAllowedHostnames, DEFAULT_HOST, rawHeaderValues, validateRequestHeaders } from "./security.js";

/**
 * The optional local review page: a loopback HTTP server that serves one page per prepared
 * transaction, where the person reviews the same verify card prepare returns and signs in their
 * own browser wallet through EIP-1193. The server holds no key and never sees a signature; the
 * wallet submits the transaction to the chain itself.
 *
 * It is off unless the operator sets EVM_REVIEW_PAGE, and it starts no listener until the first
 * page is published. Every protection the HTTP transport uses applies here: it binds loopback
 * only, and it checks Host and Origin on every request against the loopback allowlist, so a web
 * page on another origin (including one using DNS rebinding) cannot read a page or reach /claim.
 * Each page is addressed by a fresh 256-bit token, serves one transaction, and expires after a few
 * minutes. The page claims the token just before asking the wallet to send, so only one tab can
 * ever send it; after that the link shows as used.
 */

/** A page lives this long before it expires, used or not. */
const EXPIRY_MS = 5 * 60 * 1000;
/** A ceiling on live pages, so a caller cannot grow the map without bound. */
const MAX_PENDING = 16;

interface Entry {
  request: ReviewPageRequest;
  expiresAt: number;
  used: boolean;
}

export interface ReviewPageServer {
  /** Registers a transaction and returns the loopback URL of its page. Starts the listener on first use. */
  publish(request: ReviewPageRequest): Promise<{ url: string }>;
  /** Stops the listener and drops every pending page. */
  close(): Promise<void>;
}

/** Headers on every response: no referrer (so a token never leaks), no sniffing, no caching, no framing. */
const BASE_HEADERS: Record<string, string> = {
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "content-security-policy": csp(),
  "x-frame-options": "DENY",
};

/**
 * The content security policy, sent as a header so it also covers framing (a meta tag cannot).
 * Nothing loads from outside the page: the one inline script and style block run by nonce, and the
 * only request the page may make is the same-origin call that reports the transaction sent.
 */
function csp(nonce?: string): string {
  const inline = nonce ? `'nonce-${nonce}'` : "'none'";
  return `default-src 'none'; script-src ${inline}; style-src ${inline}; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

interface Page {
  html: string;
  nonce: string;
}

function htmlEscape(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

/** JSON safe to embed in a <script type="application/json"> block: a string's "<" "&" cannot start a tag or entity. */
function jsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

function renderExpired(): Page {
  return page("<h1>This review link is no longer valid</h1><p>It was already used, or it expired. Ask your assistant to prepare the transaction again.</p>", "");
}

function renderReview(request: ReviewPageRequest, expiresAt: number): Page {
  const warnings = request.warnings.map((w) => `<li>${htmlEscape(w)}</li>`).join("");
  const row = (label: string, value: string) => `<div class="row"><span class="k">${htmlEscape(label)}</span><span class="v">${htmlEscape(value)}</span></div>`;
  const body = `
    <h1>Review and sign</h1>
    ${warnings ? `<ul class="warn">${warnings}</ul>` : ""}
    <p class="effect">${htmlEscape(`${request.effect.charAt(0).toUpperCase()}${request.effect.slice(1)}, on ${request.network}.`)}</p>
    <div class="card">
      <div class="card-title">Your wallet should show</div>
      ${row("Network", request.network)}
      ${row("What to check", request.card)}
      ${row("From", request.from)}
      ${request.counterparty ? row(request.counterparty.label, request.counterparty.address) : ""}
      ${row("Transaction to", request.to)}
      ${row("Value (wei)", request.value)}
      ${row("Calldata", request.data)}
    </div>
    <p class="muted">Nothing is signed until you approve in your own wallet. Match this against what your wallet shows, and reject it if anything differs.</p>
    <button id="go" type="button">Connect wallet and send</button>
    <p id="status" class="status" role="status"></p>
    <script type="application/json" id="tx">${jsonForScript({
      chainId: request.chainId, network: request.network, from: request.from, to: request.to, data: request.data, value: request.value,
      expiresAt,
    })}</script>`;
  const script = `
    const tx = JSON.parse(document.getElementById('tx').textContent);
    const statusEl = document.getElementById('status');
    const btn = document.getElementById('go');
    const toHexChainId = (id) => '0x' + BigInt(id).toString(16);
    const say = (m, kind) => { statusEl.textContent = m; statusEl.className = 'status' + (kind ? ' ' + kind : ''); };
    let claimed = false;
    async function run() {
      if (Date.now() > tx.expiresAt) {
        say('This review link expired. Ask your assistant to prepare the transaction again.', 'err');
        btn.remove(); return;
      }
      const eth = window.ethereum;
      if (!eth) { say('No browser wallet was found. Open this page in a browser that has your wallet extension.', 'err'); return; }
      btn.disabled = true;
      try {
        const accounts = await eth.request({ method: 'eth_requestAccounts' });
        const want = tx.from.toLowerCase();
        const onAccount = (accounts || []).some((a) => (a || '').toLowerCase() === want);
        if (!onAccount) {
          say('Your wallet is on a different account than the one this was prepared for. Switch to ' + tx.from + ' in your wallet, then try again.', 'err');
          btn.disabled = false; return;
        }
        let current = await eth.request({ method: 'eth_chainId' });
        if (BigInt(current) !== BigInt(tx.chainId)) {
          try { await eth.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: toHexChainId(tx.chainId) }] }); }
          catch (e) { say('Your wallet is on the wrong network. Switch it to ' + tx.network + ', then try again.', 'err'); btn.disabled = false; return; }
          current = await eth.request({ method: 'eth_chainId' });
          if (BigInt(current) !== BigInt(tx.chainId)) {
            say('Your wallet is still on the wrong network. Switch it to ' + tx.network + ', then try again.', 'err'); btn.disabled = false; return;
          }
        }
        // Claim the link before sending, so a reload or a second tab can never send it twice. A
        // rejection in the wallet leaves this tab able to try again; it already holds the claim.
        if (!claimed) {
          const claim = await fetch('/claim' + location.search, { method: 'POST' });
          if (claim.status !== 204) {
            say('This review link was already used or expired. Ask your assistant to prepare the transaction again.', 'err');
            btn.remove(); return;
          }
          claimed = true;
        }
        const params = { from: tx.from, to: tx.to, value: '0x' + BigInt(tx.value).toString(16), chainId: toHexChainId(tx.chainId) };
        if (tx.data && tx.data !== '0x') params.data = tx.data;
        const hash = await eth.request({ method: 'eth_sendTransaction', params: [params] });
        say('Sent. Transaction hash: ' + hash + '. This page is now closed; you can close the tab.', 'ok');
        btn.remove();
        // Tell the server this page is finished, so it stops listening once no other page is open.
        try { await fetch('/done' + location.search, { method: 'POST' }); } catch (e) {}
      } catch (e) {
        say('Not sent: ' + ((e && e.message) ? e.message : 'the wallet rejected or could not complete the request') + '. Nothing was signed.', 'err');
        btn.disabled = false;
      }
    }
    btn.addEventListener('click', run);`;
  return page(body, script);
}

/** The page shell: a fresh nonce for the one inline script and the one style block, no external resources. */
function page(body: string, script: string): Page {
  const nonce = randomBytes(16).toString("base64");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Review and sign</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; }
  body { font: 15px/1.5 system-ui, sans-serif; max-width: 640px; margin: 2rem auto; padding: 0 1rem; }
  h1 { font-size: 1.3rem; }
  .warn { background: #3a0d1a; color: #ffd7e0; border: 1px solid #ff3c74; border-radius: 8px; padding: .6rem 1rem; }
  .effect { font-weight: 600; }
  .card { border: 1px solid #888; border-radius: 8px; padding: .5rem 1rem; margin: 1rem 0; }
  .card-title { font-size: .8rem; text-transform: uppercase; letter-spacing: .04em; opacity: .7; margin: .3rem 0 .6rem; }
  .row { display: flex; gap: 1rem; padding: .25rem 0; border-top: 1px solid #8884; }
  .row:first-of-type { border-top: 0; }
  .k { flex: 0 0 8rem; opacity: .7; }
  .v { flex: 1; word-break: break-all; font-family: ui-monospace, monospace; }
  .muted { opacity: .75; font-size: .9rem; }
  button { font-size: 1rem; padding: .6rem 1.2rem; border-radius: 8px; border: 0; background: #62c4ff; color: #04121f; cursor: pointer; }
  button:disabled { opacity: .5; cursor: default; }
  .status { word-break: break-all; }
  .status.ok { color: #39d98a; } .status.err { color: #ff3c74; }
</style>
</head>
<body>
${body}
${script ? `<script nonce="${nonce}">${script}</script>` : ""}
</body>
</html>`;
  return { html, nonce };
}

export function createReviewPageServer(options?: { expiryMs?: number }): ReviewPageServer {
  // The review page is loopback only, always; there is no configuration that could bind it wider.
  const host = DEFAULT_HOST;
  const expiryMs = options?.expiryMs ?? EXPIRY_MS;
  const allowed = buildAllowedHostnames(host);
  const entries = new Map<string, Entry>();
  let server: ReturnType<typeof createHttpServer> | undefined;
  let starting: Promise<number> | undefined;
  let port = 0;
  /** Open sockets, so stopping drops keep-alive connections too rather than leaving them to time out. */
  const sockets = new Set<Socket>();

  const sweep = () => {
    const now = Date.now();
    for (const [token, entry] of entries) if (entry.used || entry.expiresAt <= now) entries.delete(token);
  };
  const live = (token: string | null): Entry | undefined => {
    if (!token) return undefined;
    const entry = entries.get(token);
    return entry && !entry.used && entry.expiresAt > Date.now() ? entry : undefined;
  };

  function handle(req: IncomingMessage, res: ServerResponse): void {
    // No route reads a request body, so drain it; an unconsumed body stalls a keep-alive connection.
    req.resume();
    try {
      const reason = validateRequestHeaders(
        { host: rawHeaderValues(req.rawHeaders, "host"), origin: rawHeaderValues(req.rawHeaders, "origin") },
        allowed
      );
      if (reason) {
        res.writeHead(403, { ...BASE_HEADERS, "content-type": "text/plain" });
        res.end("Forbidden");
        return;
      }
      // Split the path off by hand, like http-server.ts: new URL throws ERR_INVALID_URL on a malformed
      // request line (such as "GET http://[ HTTP/1.1"), and an uncaught throw here would kill the process.
      const target = req.url ?? "/";
      const query = target.indexOf("?");
      const path = query === -1 ? target : target.slice(0, query);
      const token = query === -1 ? null : new URLSearchParams(target.slice(query + 1)).get("t");
      if (req.method === "GET" && path === "/review") {
        const entry = live(token);
        const { html, nonce } = entry ? renderReview(entry.request, entry.expiresAt) : renderExpired();
        res.writeHead(entry ? 200 : 410, { ...BASE_HEADERS, "content-security-policy": csp(nonce), "content-type": "text/html; charset=utf-8" });
        res.end(html);
        return;
      }
      if (req.method === "POST" && path === "/claim") {
        // One claim per token: the first marks it used, and every later claim, reload or tab is refused.
        const entry = live(token);
        if (entry) entry.used = true;
        res.writeHead(entry ? 204 : 410, BASE_HEADERS);
        res.end();
        return;
      }
      if (req.method === "POST" && path === "/done") {
        const entry = token ? entries.get(token) : undefined;
        if (entry) entry.used = true;
        // Close this socket too, so a keep-alive connection cannot outlive a stopped listener.
        res.writeHead(204, { ...BASE_HEADERS, connection: "close" });
        res.end();
        stopIfIdle(req.socket);
        return;
      }
      res.writeHead(404, { ...BASE_HEADERS, "content-type": "text/plain" });
      res.end("Not found");
    } catch {
      // Defense in depth: nothing above should throw, but a throw must never crash the shared server.
      if (res.headersSent) res.end();
      else {
        res.writeHead(400, { ...BASE_HEADERS, "content-type": "text/plain" });
        res.end("Bad request");
      }
    }
  }

  /**
   * Stops listening once no page is live: after the last page is used, or when it expires. The port
   * is then closed rather than left open, and the next publish starts a new listener on a new port.
   */
  function stopIfIdle(finishing?: Socket): void {
    sweep();
    if (entries.size > 0 || !server) return;
    const current = server;
    server = undefined;
    starting = undefined;
    current.close();
    // No page is live, so no other socket can be mid-request for one; the finishing socket closes after its response.
    for (const socket of sockets) if (socket !== finishing) socket.destroy();
  }

  async function ensureStarted(): Promise<number> {
    if (server) return port;
    if (!starting) {
      starting = new Promise<number>((resolve, reject) => {
        const created = createHttpServer((req, res) => {
          // A socket that outlived its stopped listener (Bun does not report every connection to
          // destroy) gets nothing: only the listener that is currently up serves pages.
          if (server !== created) {
            req.socket.destroy();
            return;
          }
          handle(req, res);
        });
        created.on("connection", (socket: Socket) => {
          sockets.add(socket);
          socket.on("close", () => sockets.delete(socket));
        });
        created.on("error", reject);
        // Port 0 lets the OS pick a free loopback port that only this process advertises.
        created.listen(0, host, () => {
          const address = created.address();
          port = typeof address === "object" && address ? address.port : 0;
          server = created;
          // An open review page must not keep a finished MCP session alive; the live transport holds the loop.
          created.unref();
          resolve(port);
        });
      }).catch((error) => {
        // Don't cache a failed start: let the next publish try again rather than failing forever.
        starting = undefined;
        throw error;
      });
    }
    return starting;
  }

  return {
    async publish(request) {
      sweep();
      if (entries.size >= MAX_PENDING) {
        throw new Error("too many review pages are open");
      }
      // Register before starting, so a concurrent stopIfIdle sees a live page and keeps the listener.
      const token = randomBytes(32).toString("base64url");
      entries.set(token, { request, expiresAt: Date.now() + expiryMs, used: false });
      let listening: number;
      try {
        listening = await ensureStarted();
      } catch (error) {
        entries.delete(token);
        throw error;
      }
      // Close the listener when this page expires, unless another page is still live then.
      setTimeout(stopIfIdle, expiryMs + 50).unref();
      return { url: `http://${host}:${listening}/review?t=${token}` };
    },
    async close() {
      entries.clear();
      const current = server;
      server = undefined;
      starting = undefined;
      if (!current) return;
      const closed = new Promise<void>((resolve) => current.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}
