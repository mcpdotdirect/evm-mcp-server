import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { inputRequired, type ServerContext } from "@modelcontextprotocol/server";
import { createServer } from "../src/mcp/server.js";
import {
  CONFIRMATION_TTL_SECONDS,
  confirmations,
  createConfirmations,
  createOperationDigest,
  isConfirmationState,
} from "../src/mcp/request-state.js";
import { connectClient } from "./helpers.js";

/** A request context as the SDK hands it over: stdio has no `http`; a signed-in HTTP caller has a token. */
function ctxFor(method = "tools/call", token?: string): ServerContext {
  return { mcpReq: { method }, http: token ? { authInfo: { token } } : undefined } as unknown as ServerContext;
}

/** An HTTP request with no sign-in, which is every request to the loopback HTTP server. */
function unauthenticatedHttp(): ServerContext {
  return { mcpReq: { method: "tools/call" }, http: {} } as unknown as ServerContext;
}

afterEach(() => setSystemTime());

describe("createOperationDigest", () => {
  test("is the same for the same operation whatever the key order", async () => {
    const a = await createOperationDigest("submit", { to: "0x1", value: "5", nested: { b: 1, a: 2 } });
    const b = await createOperationDigest("submit", { nested: { a: 2, b: 1 }, value: "5", to: "0x1" });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  test("changes when anything the person agrees to changes, the tool name included", async () => {
    const base = { arguments: { to: "0x1", value: "5" }, chainId: 1 };
    const digest = await createOperationDigest("submit", base);
    expect(await createOperationDigest("sign", base)).not.toBe(digest);
    expect(await createOperationDigest("submit", { ...base, arguments: { to: "0x1", value: "6" } })).not.toBe(digest);
    expect(await createOperationDigest("submit", { ...base, arguments: { to: "0x2", value: "5" } })).not.toBe(digest);
    expect(await createOperationDigest("submit", { ...base, chainId: 8453 })).not.toBe(digest);
  });

  test("keeps array order and tells a number from a string", async () => {
    expect(await createOperationDigest("t", { list: [1, 2] })).not.toBe(await createOperationDigest("t", { list: [2, 1] }));
    expect(await createOperationDigest("t", { value: 5 })).not.toBe(await createOperationDigest("t", { value: "5" }));
  });

  test("sorts keys by code unit, so the digest does not move with the machine's locale", async () => {
    // A locale-aware sort would put "a" before "B". Code-unit order puts "B" first,
    // so this is the SHA-256 of {"operation":{"B":2,"a":1},"tool":"submit"}.
    const expected = "08cf6cec414ea5fe8dd52b2916f31e247de8720371999ac45b31ab5d7fa0a6ef";
    expect(await createOperationDigest("submit", { a: 1, B: 2 })).toBe(expected);
    expect(await createOperationDigest("submit", { B: 2, a: 1 })).toBe(expected);
  });

  test("accepts null, booleans and objects without a prototype", async () => {
    const bare = Object.assign(Object.create(null), { a: null, b: true });
    expect(await createOperationDigest("t", bare)).toBe(await createOperationDigest("t", { b: true, a: null }));
  });

  test("refuses anything JSON would change or drop, and names where it is", async () => {
    class Order {
      toJSON() {
        return { same: true };
      }
    }
    const refused: Array<[unknown, string]> = [
      [undefined, "$.operation is undefined"],
      [() => 1, "$.operation is function"],
      [10n, "$.operation is bigint"],
      [Symbol("s"), "$.operation is symbol"],
      [{ fee: Number.NaN }, "$.operation.fee is not a finite number"],
      [{ fee: Number.POSITIVE_INFINITY }, "$.operation.fee is not a finite number"],
      [{ memo: undefined }, "$.operation.memo is undefined"],
      [{ list: [1, undefined] }, "$.operation.list[1] is undefined"],
      // A hole would otherwise be written as null, the same as an array that holds null.
      [{ list: [, 1] }, "$.operation.list[0] is undefined"],
      [{ list: new Array(2) }, "$.operation.list[0] is undefined"],
      [{ at: new Date(1) }, "$.operation.at is not a plain object"],
      [{ seen: new Map([["a", 1]]) }, "$.operation.seen is not a plain object"],
      [{ seen: new Set([1]) }, "$.operation.seen is not a plain object"],
      [{ nested: { order: new Order() } }, "$.operation.nested.order is not a plain object"],
    ];
    for (const [value, where] of refused) {
      await expect(createOperationDigest("t", value)).rejects.toThrow(`An operation to confirm must be JSON: ${where}`);
    }
  });
});

describe("confirmation state", () => {
  test("lasts five minutes", () => {
    expect(CONFIRMATION_TTL_SECONDS).toBe(300);
  });

  test("a minted state verifies and carries what was sealed", async () => {
    const c = createConfirmations();
    const digest = await createOperationDigest("submit", {});
    const state = await c.codec.verify(await c.mint(digest, ctxFor()), ctxFor());
    expect(isConfirmationState(state)).toBe(true);
    expect(state.operationDigest).toBe(digest);
    expect(state.purpose).toBe("wallet-operation-confirmation");
    expect(state.expiresAt - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(300);
    expect(state.expiresAt - Math.floor(Date.now() / 1000)).toBeGreaterThan(290);
  });

  test("every confirmation has its own nonce", async () => {
    const c = createConfirmations();
    const digest = await createOperationDigest("submit", {});
    const one = await c.codec.verify(await c.mint(digest, ctxFor()), ctxFor());
    const two = await c.codec.verify(await c.mint(digest, ctxFor()), ctxFor());
    expect(one.nonce).not.toBe(two.nonce);
  });

  test("a tampered state is refused", async () => {
    const c = createConfirmations();
    const sealed = await c.mint(await createOperationDigest("submit", {}), ctxFor());
    const [version, body, mac] = sealed.split(".") as [string, string, string];
    const forged = JSON.parse(Buffer.from(body, "base64url").toString());
    forged.p.operationDigest = await createOperationDigest("something else", {});
    const reBody = Buffer.from(JSON.stringify(forged)).toString("base64url");
    await expect(c.codec.verify(`${version}.${reBody}.${mac}`, ctxFor())).rejects.toThrow();
    await expect(c.codec.verify(`${version}.${body}.${mac[0] === "A" ? "B" : "A"}${mac.slice(1)}`, ctxFor())).rejects.toThrow();
    await expect(c.codec.verify("not a state", ctxFor())).rejects.toThrow();
  });

  test("a state from another process (another key) is refused", async () => {
    const theirs = createConfirmations();
    const mine = createConfirmations();
    const sealed = await theirs.mint(await createOperationDigest("submit", {}), ctxFor());
    await expect(mine.codec.verify(sealed, ctxFor())).rejects.toThrow();
  });

  test("a state is bound to the request method and to the caller", async () => {
    const c = createConfirmations();
    const sealed = await c.mint(await createOperationDigest("submit", {}), ctxFor("tools/call", "token-a"));
    await expect(c.codec.verify(sealed, ctxFor("tools/call", "token-a"))).resolves.toBeDefined();
    await expect(c.codec.verify(sealed, ctxFor("tools/call", "token-b"))).rejects.toThrow();
    await expect(c.codec.verify(sealed, ctxFor("tools/call"))).rejects.toThrow();
    await expect(c.codec.verify(sealed, ctxFor("prompts/get", "token-a"))).rejects.toThrow();
  });

  test("a state minted for stdio does not verify for an HTTP caller", async () => {
    const c = createConfirmations();
    const sealed = await c.mint(await createOperationDigest("submit", {}), ctxFor());
    await expect(c.codec.verify(sealed, unauthenticatedHttp())).rejects.toThrow();
  });

  test("no confirmation is minted for an HTTP caller who is not signed in", async () => {
    const c = createConfirmations();
    const digest = await createOperationDigest("submit", {});
    await expect(c.mint(digest, unauthenticatedHttp())).rejects.toThrow("signed-in caller");
    // A sign-in that carries no token is not a caller either: it would bind like no sign-in at all.
    const emptyToken = { mcpReq: { method: "tools/call" }, http: { authInfo: { token: "" } } } as unknown as ServerContext;
    await expect(c.mint(digest, emptyToken)).rejects.toThrow("signed-in caller");
    await expect(c.mint(digest, ctxFor("tools/call", "token-a"))).resolves.toBeString();
    await expect(c.mint(digest, ctxFor())).resolves.toBeString();
  });

  test("a state is good for five minutes and no longer", async () => {
    const c = createConfirmations();
    const start = Date.now();
    const sealed = await c.mint(await createOperationDigest("submit", {}), ctxFor());
    setSystemTime(new Date(start + 299 * 1000));
    await expect(c.codec.verify(sealed, ctxFor())).resolves.toBeDefined();
    setSystemTime(new Date(start + 301 * 1000));
    await expect(c.codec.verify(sealed, ctxFor())).rejects.toThrow();
  });
});

describe("consume", () => {
  test("spends a confirmation once", async () => {
    const c = createConfirmations();
    const digest = await createOperationDigest("submit", {});
    const state = await c.codec.verify(await c.mint(digest, ctxFor()), ctxFor());
    expect(c.consume(state, digest)).toBe(true);
    expect(c.consume(state, digest)).toBe(false);
  });

  test("refuses a different operation, and that does not spend it", async () => {
    const c = createConfirmations();
    const digest = await createOperationDigest("submit", { value: "1" });
    const other = await createOperationDigest("submit", { value: "100" });
    const state = await c.codec.verify(await c.mint(digest, ctxFor()), ctxFor());
    expect(c.consume(state, other)).toBe(false);
    expect(c.consume(state, digest)).toBe(true);
  });

  test("refuses an expired confirmation", async () => {
    const c = createConfirmations();
    const digest = await createOperationDigest("submit", {});
    const state = await c.codec.verify(await c.mint(digest, ctxFor()), ctxFor());
    setSystemTime(new Date(Date.now() + 301 * 1000));
    expect(c.consume(state, digest)).toBe(false);
  });

  test("refuses anything that is not a confirmation state", async () => {
    const c = createConfirmations();
    const digest = await createOperationDigest("submit", {});
    for (const junk of [undefined, null, "a string", 5, {}, { purpose: "wallet-operation-confirmation" }]) {
      expect(c.consume(junk, digest)).toBe(false);
    }
  });

  test("isConfirmationState checks every field", () => {
    const good = { purpose: "wallet-operation-confirmation", operationDigest: "d", nonce: "n", expiresAt: 1 };
    expect(isConfirmationState(good)).toBe(true);
    for (const bad of [
      { ...good, purpose: "other" },
      { ...good, operationDigest: 1 },
      { ...good, operationDigest: undefined },
      { ...good, nonce: 1 },
      { ...good, nonce: "" },
      { ...good, expiresAt: "1" },
      { ...good, expiresAt: Number.NaN },
      { ...good, expiresAt: Number.POSITIVE_INFINITY },
    ]) {
      expect(isConfirmationState(bad)).toBe(false);
    }
  });

  test("forgets a spent nonce once it would have expired, and not before", async () => {
    const c = createConfirmations();
    const digest = await createOperationDigest("submit", {});
    const first = await c.codec.verify(await c.mint(digest, ctxFor()), ctxFor());
    expect(c.consume(first, digest)).toBe(true);
    expect(c.spentCount()).toBe(1);

    setSystemTime(new Date(Date.now() + 295 * 1000));
    await c.mint(digest, ctxFor());
    expect(c.spentCount()).toBe(1);

    setSystemTime(new Date(Date.now() + 10 * 1000));
    await c.mint(digest, ctxFor());
    expect(c.spentCount()).toBe(0);
  });

  test("consuming also drops the spent nonces that have expired", async () => {
    const c = createConfirmations();
    const digest = await createOperationDigest("submit", {});
    const first = await c.codec.verify(await c.mint(digest, ctxFor()), ctxFor());
    const later = await c.codec.verify(await c.mint(digest, ctxFor()), ctxFor());
    expect(c.consume(first, digest)).toBe(true);
    expect(c.spentCount()).toBe(1);

    // Nothing is minted from here on, so only consume can clean up. The second state has expired too.
    setSystemTime(new Date(Date.now() + 305 * 1000));
    expect(c.consume(later, digest)).toBe(false);
    expect(c.spentCount()).toBe(0);
  });

  test("a clock stepped back does not bring a spent confirmation back to life", async () => {
    const c = createConfirmations();
    const digest = await createOperationDigest("submit", {});
    const first = await c.codec.verify(await c.mint(digest, ctxFor()), ctxFor());
    expect(c.consume(first, digest)).toBe(true);

    // Time passes and the spent nonce is forgotten, then the system clock is set back.
    setSystemTime(new Date(Date.now() + 301 * 1000));
    await c.mint(digest, ctxFor());
    expect(c.spentCount()).toBe(0);

    setSystemTime();
    expect(c.consume(first, digest)).toBe(false);
  });
});

describe("the server's requestState check", () => {
  /**
   * A throwaway tool that asks once and then answers "sent" or "refused". Note that `consume() === true`
   * only means a round was issued for this operation; a real tool must also require an accepted reply.
   */
  function registerConfirmTool(server: ReturnType<typeof createServer>, name: string, issued: string[] = []) {
    server.registerTool(name, { description: "test only" }, async (ctx) => {
      const digest = await createOperationDigest(name, {});
      const state = ctx.mcpReq.requestState();
      if (state === undefined) {
        const sealed = await confirmations.mint(digest, ctx);
        issued.push(sealed);
        return inputRequired({ requestState: sealed }) as never;
      }
      return { content: [{ type: "text" as const, text: confirmations.consume(state, digest) ? "sent" : "refused" }] };
    });
  }

  const callWithState = (client: Awaited<ReturnType<typeof connectClient>>, name: string, requestState: string) =>
    (client as unknown as { request(r: unknown): Promise<{ content: { text: string }[] }> }).request({
      method: "tools/call",
      params: { name, arguments: {}, requestState },
    });

  test("a confirmation goes round once and the send happens once", async () => {
    const issued: string[] = [];
    const server = createServer();
    registerConfirmTool(server, "confirm_once", issued);
    const client = await connectClient(server);
    const result = (await client.callTool({ name: "confirm_once", arguments: {} })) as { content: { text: string }[] };
    expect(result.content[0]?.text).toBe("sent");
    expect(issued).toHaveLength(1);

    // The same sealed state sent again is genuine but spent.
    const replay = await callWithState(client, "confirm_once", issued[0]!);
    expect(replay.content[0]?.text).toBe("refused");
  });

  test("a confirmation for one tool does not work for another, and trying does not spend it", async () => {
    const server = createServer();
    registerConfirmTool(server, "confirm_a");
    registerConfirmTool(server, "confirm_b");
    const client = await connectClient(server);
    // Minted for confirm_a and never used, so a refusal below is about the tool and not a spent nonce.
    const forA = await confirmations.mint(await createOperationDigest("confirm_a", {}), ctxFor());

    expect((await callWithState(client, "confirm_b", forA)).content[0]?.text).toBe("refused");
    expect((await callWithState(client, "confirm_a", forA)).content[0]?.text).toBe("sent");
  });

  test("a forged or foreign requestState is refused before any tool runs", async () => {
    const server = createServer();
    registerConfirmTool(server, "confirm_forged");
    const client = await connectClient(server);
    const foreign = await createConfirmations().mint(await createOperationDigest("confirm_forged", {}), ctxFor());
    for (const state of ["forged", "v1.e30.AAAA", foreign]) {
      await expect(callWithState(client, "confirm_forged", state)).rejects.toMatchObject({
        message: "Invalid or expired requestState",
        code: -32602,
      });
    }
  });

  test("a requestState sent to a tool that never asked for one is refused", async () => {
    const client = await connectClient(createServer());
    await expect(callWithState(client, "chains", "forged")).rejects.toMatchObject({ code: -32602 });
  });
});
