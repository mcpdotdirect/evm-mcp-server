import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  getAddress,
  parseGwei,
  parseTransaction,
  recoverMessageAddress,
  recoverTransactionAddress,
  type Address,
  type Hex,
  type TransactionSerializable,
} from "viem";
import { privateKeyToAccount, type LocalAccount } from "viem/accounts";
import { EvmError } from "../src/core/errors.js";
import { redactSecrets } from "../src/core/rpc.js";
import { loadSignerConfig } from "../src/signing/signer.js";
import { remoteSigner, type RemoteProtocol } from "../src/signing/remote.js";
import { verifySigner } from "../src/signing/startup.js";

const ACCOUNT = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const OTHER = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");
const RECIPIENT: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const PROTOCOLS: RemoteProtocol[] = ["web3signer", "clef"];

const eip1559: TransactionSerializable = {
  type: "eip1559",
  chainId: 8453,
  nonce: 7,
  to: RECIPIENT,
  value: 1_000n,
  data: "0xa9059cbb00000000000000000000000070997970c51812dc3a010c7d01b50e0d17dc79c80000000000000000000000000000000000000000000000000000000000000001",
  gas: 60_000n,
  maxFeePerGas: parseGwei("2"),
  maxPriorityFeePerGas: parseGwei("1"),
};

const legacy: TransactionSerializable = { type: "legacy", chainId: 8453, nonce: 7, to: RECIPIENT, value: 1_000n, gas: 21_000n, gasPrice: parseGwei("3") };

interface Control {
  /** Who actually signs, whatever account the request names. */
  key: LocalAccount;
  /** Changes what gets signed, as a hostile or buggy service might. */
  alter: (transaction: TransactionSerializable) => TransactionSerializable;
  status: number;
  error?: string;
  /** Replaces the whole result. */
  result?: unknown;
  delayMs: number;
  redirectTo?: string;
  /** Sends the start of an answer, then nothing more. */
  stallBody?: boolean;
}

/** A signing service on a real loopback port that speaks both protocols, so the adapters are tested over HTTP. */
function startService() {
  const seen: { method: string; params: unknown[]; path: string; href: string; authorization: string | null }[] = [];
  const control: Control = { key: ACCOUNT, alter: (transaction) => transaction, status: 200, delayMs: 0 };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (control.redirectTo) return Response.redirect(control.redirectTo, 307);
      const body = (await request.json()) as { id: number; method: string; params: unknown[] };
      seen.push({ method: body.method, params: body.params, path: url.pathname, href: request.url, authorization: request.headers.get("authorization") });
      if (control.delayMs) await Bun.sleep(control.delayMs);
      if (control.status !== 200) return new Response("unavailable", { status: control.status });
      if (control.stallBody) {
        return new Response(new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0",')) }), { headers: { "content-type": "application/json" } });
      }
      const reply = (result: unknown, error?: { code: number; message: string }) =>
        Response.json({ jsonrpc: "2.0", id: body.id, ...(error ? { error } : { result }) });
      if (control.error) return reply(undefined, { code: -32000, message: control.error });
      if (control.result !== undefined) return reply(control.result);
      if (body.method === "eth_signTransaction" || body.method === "account_signTransaction") {
        const clef = body.method === "account_signTransaction";
        const p = body.params[0] as Record<string, string>;
        // Each protocol names the calldata its own way; anything else is refused, as a real service would.
        if (clef ? "data" in p : "input" in p) return reply(undefined, { code: -32602, message: "unexpected field" });
        const common = { chainId: Number(p.chainId), nonce: Number(p.nonce), gas: BigInt(p.gas), to: p.to as Address, value: BigInt(p.value), data: (clef ? p.input : p.data) as Hex };
        const transaction: TransactionSerializable =
          p.type === "0x2"
            ? { ...common, type: "eip1559", maxFeePerGas: BigInt(p.maxFeePerGas), maxPriorityFeePerGas: BigInt(p.maxPriorityFeePerGas) }
            : { ...common, type: "legacy", gasPrice: BigInt(p.gasPrice) };
        const raw = await control.key.signTransaction(control.alter(transaction));
        return reply(clef ? { raw, tx: { from: p.from } } : raw);
      }
      if (body.method === "eth_sign" || body.method === "account_signData") {
        const clef = body.method === "account_signData";
        const data = (clef ? body.params[2] : body.params[1]) as Hex;
        return reply(await control.key.signMessage({ message: { raw: data } }));
      }
      return reply(undefined, { code: -32601, message: "method not found" });
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  return { server, seen, control, origin, url: `${origin}/rpc/v1` };
}

const service = startService();
afterAll(() => service.server.stop(true));
beforeEach(() => {
  service.seen.length = 0;
  Object.assign(service.control, { key: ACCOUNT, alter: (t: TransactionSerializable) => t, status: 200, error: undefined, result: undefined, delayMs: 0, redirectTo: undefined, stallBody: undefined });
});

const signerFor = (protocol: RemoteProtocol, extra: { signTimeoutMs?: number; verifyTimeoutMs?: number; url?: string; address?: Address } = {}) =>
  remoteSigner({ url: extra.url ?? service.url, address: extra.address ?? ACCOUNT.address, protocol, signTimeoutMs: extra.signTimeoutMs, verifyTimeoutMs: extra.verifyTimeoutMs });

async function failure(promise: Promise<unknown>): Promise<EvmError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(EvmError);
    return error as EvmError;
  }
  throw new Error("expected a refusal");
}

describe("remote signer: signing", () => {
  for (const protocol of PROTOCOLS) {
    test(`${protocol}: signs a call and a legacy transaction, and the result is checked against the request`, async () => {
      const signer = signerFor(protocol);
      for (const transaction of [eip1559, legacy]) {
        const raw = await signer.signTransaction(transaction);
        expect(await recoverTransactionAddress({ serializedTransaction: raw as never })).toBe(ACCOUNT.address);
        const parsed = parseTransaction(raw);
        expect(parsed.to?.toLowerCase()).toBe(RECIPIENT.toLowerCase());
        expect(parsed.chainId).toBe(8453);
        expect(parsed.nonce).toBe(7);
        expect(parsed.value).toBe(1_000n);
      }
    });

    test(`${protocol}: asks with the method and field names that protocol documents`, async () => {
      await signerFor(protocol).signTransaction(eip1559);
      const [call] = service.seen;
      const params = call.params[0] as Record<string, string>;
      expect(call.method).toBe(protocol === "clef" ? "account_signTransaction" : "eth_signTransaction");
      expect(call.path).toBe("/rpc/v1");
      expect(params.from).toBe(ACCOUNT.address);
      expect(params.type).toBe("0x2");
      expect(params.chainId).toBe("0x2105");
      expect(params.nonce).toBe("0x7");
      expect(params.maxFeePerGas).toBe("0x77359400");
      expect(protocol === "clef" ? params.input : params.data).toBe(eip1559.data as string);
    });

    test(`${protocol}: a transaction the service changed is refused, whatever it changed`, async () => {
      const changes: Record<string, (t: TransactionSerializable) => TransactionSerializable> = {
        recipient: (t) => ({ ...t, to: "0x90F79bf6EB2c4f870365E785982E1f101E93b906" }),
        value: (t) => ({ ...t, value: 1_001n }),
        calldata: (t) => ({ ...t, data: "0xa9059cbb" }),
        chain: (t) => ({ ...t, chainId: 1 }),
        nonce: (t) => ({ ...t, nonce: 8 }),
        gas: (t) => ({ ...t, gas: 60_001n }),
        maxFee: (t) => ({ ...t, maxFeePerGas: parseGwei("3") } as TransactionSerializable),
        tip: (t) => ({ ...t, maxPriorityFeePerGas: parseGwei("2") } as TransactionSerializable),
        accessList: (t) => ({ ...t, accessList: [{ address: OTHER.address, storageKeys: [] }] } as TransactionSerializable),
        type: (t) => ({ type: "legacy", chainId: t.chainId, nonce: t.nonce, to: t.to, value: t.value, data: t.data, gas: t.gas, gasPrice: parseGwei("2") } as TransactionSerializable),
      };
      const signer = signerFor(protocol);
      for (const [name, alter] of Object.entries(changes)) {
        service.control.alter = alter;
        const error = await failure(signer.signTransaction(eip1559));
        expect(error.code, name).toBe("SIGNER_ERROR");
        expect(error.detail, name).toContain("not the one that was approved");
      }
    });

    test(`${protocol}: a legacy transaction with a changed gas price is refused`, async () => {
      service.control.alter = (t) => ({ ...t, gasPrice: parseGwei("4") } as TransactionSerializable);
      const error = await failure(signerFor(protocol).signTransaction(legacy));
      expect(error.detail).toContain("not the one that was approved");
    });

    test(`${protocol}: a signature from another account is refused`, async () => {
      service.control.key = OTHER;
      const error = await failure(signerFor(protocol).signTransaction(eip1559));
      expect(error.code).toBe("SIGNER_ERROR");
      expect(error.detail).toContain("signed by another account");
    });

    test(`${protocol}: an answer that is not a signed transaction is refused`, async () => {
      for (const result of [null, 7, "nope", "0x", "0x1234", { raw: 5 }, { raw: "nope" }, ["0x02"]]) {
        service.control.result = result;
        const error = await failure(signerFor(protocol).signTransaction(eip1559));
        expect(error.detail, JSON.stringify(result)).toContain("not a signed transaction");
      }
    });

    test(`${protocol}: the service's own refusal is shown as one short line`, async () => {
      service.control.error = `denied\nby rule ${"x".repeat(400)}\u0007\u001b[31m`;
      const error = await failure(signerFor(protocol).signTransaction(eip1559));
      expect(error.code).toBe("SIGNER_ERROR");
      expect(error.detail).toMatch(/^The signing service refused: denied by rule x+/);
      expect(error.detail).not.toMatch(/[\u0000-\u001f\u007f]/);
      expect(error.detail.length).toBeLessThan(220);
    });

    test(`${protocol}: a refusal that echoes the service's URL does not repeat its token`, async () => {
      const url = `${service.url}?token=SignerToken77`;
      service.control.error = `no policy for request to ${url}`;
      const error = await failure(signerFor(protocol, { url }).signTransaction(eip1559));
      expect(error.code).toBe("SIGNER_ERROR");
      expect(error.detail).toContain("The signing service refused");
      expect(error.message).not.toContain("SignerToken77");
    });

    test(`${protocol}: a user and password in the URL are sent as a Basic header, not in the URL`, async () => {
      const url = service.url.replace("http://", "http://signer:p%40ss@");
      await signerFor(protocol, { url }).signTransaction(eip1559);
      const [call] = service.seen;
      expect(call.authorization).toBe(`Basic ${Buffer.from("signer:p@ss").toString("base64")}`);
      expect(call.href).not.toContain("signer:");
      expect(call.href).not.toContain("p%40ss");
    });

    test(`${protocol}: an answer far too large to be a signature is refused`, async () => {
      service.control.result = `0x${"ab".repeat(600_000)}`;
      const error = await failure(signerFor(protocol).signTransaction(eip1559));
      expect(error.code).toBe("SIGNER_ERROR");
      expect(error.detail).toContain("too large");
    });

    test(`${protocol}: an HTTP failure, a redirect and a service that is not there are each refused`, async () => {
      service.control.status = 500;
      expect((await failure(signerFor(protocol).signTransaction(eip1559))).detail).toContain("HTTP 500");

      const elsewhere = startService();
      try {
        service.control.status = 200;
        service.control.redirectTo = `${elsewhere.origin}/steal`;
        const redirected = await failure(signerFor(protocol).signTransaction(eip1559));
        expect(redirected.detail).toContain("HTTP 307");
        expect(elsewhere.seen).toHaveLength(0);
      } finally {
        elsewhere.server.stop(true);
      }

      const gone = startService();
      const goneUrl = gone.url;
      gone.server.stop(true);
      const unreachable = await failure(signerFor(protocol, { url: goneUrl }).signTransaction(eip1559));
      expect(unreachable.detail).toContain("could not be reached");
      expect(unreachable.message).not.toContain(goneUrl);
      expect(unreachable.message).not.toContain("127.0.0.1");
    });

    test(`${protocol}: a service that does not answer in time is given up on`, async () => {
      service.control.delayMs = 400;
      const error = await failure(signerFor(protocol, { signTimeoutMs: 50 }).signTransaction(eip1559));
      expect(error.detail).toContain("did not answer in time");
    });

    test(`${protocol}: a service that starts an answer and then stalls is given up on`, async () => {
      service.control.stallBody = true;
      const error = await failure(signerFor(protocol, { signTimeoutMs: 100 }).signTransaction(eip1559));
      expect(error.code).toBe("SIGNER_ERROR");
      expect(error.detail).toContain("did not answer in time");
    });
  }
});

describe("remote signer: checking the account at startup", () => {
  for (const protocol of PROTOCOLS) {
    test(`${protocol}: a fresh message is signed, and its signer is the configured account`, async () => {
      const signer = signerFor(protocol);
      await signer.verify?.();
      await signer.verify?.();
      expect(service.seen.map((call) => call.method)).toEqual(Array(2).fill(protocol === "clef" ? "account_signData" : "eth_sign"));
      const [first, second] = service.seen.map((call) => (protocol === "clef" ? call.params[2] : call.params[1]) as Hex);
      expect(first).not.toBe(second);
      expect(await recoverMessageAddress({ message: { raw: first }, signature: await ACCOUNT.signMessage({ message: { raw: first } }) })).toBe(ACCOUNT.address);
      if (protocol === "clef") expect(service.seen[0].params.slice(0, 2)).toEqual(["text/plain", ACCOUNT.address]);
      else expect(service.seen[0].params[0]).toBe(ACCOUNT.address);
    });

    test(`${protocol}: a service that signs for another account fails the check`, async () => {
      service.control.key = OTHER;
      const error = await failure(signerFor(protocol).verify?.() as Promise<void>);
      expect(error.code).toBe("SIGNER_CONFIG_INVALID");
      expect(error.detail).toContain("does not sign for the account in EVM_SIGNER_ADDRESS");
    });

    test(`${protocol}: a configured address that is another account's fails the check, even if the service signs`, async () => {
      const error = await failure(signerFor(protocol, { address: OTHER.address }).verify?.() as Promise<void>);
      expect(error.detail).toContain("does not sign for the account in EVM_SIGNER_ADDRESS");
    });

    test(`${protocol}: an answer that is not a signature fails the check`, async () => {
      for (const result of [null, "0x", "0x1234", "nope", `0x${"0".repeat(130)}`]) {
        service.control.result = result;
        const error = await failure(signerFor(protocol).verify?.() as Promise<void>);
        expect(error.code, JSON.stringify(result)).toBe("SIGNER_CONFIG_INVALID");
      }
    });

    test(`${protocol}: a service that is down fails the check with the service's own error`, async () => {
      service.control.error = "account locked";
      const error = await failure(signerFor(protocol).verify?.() as Promise<void>);
      expect(error.detail).toContain("account locked");
    });
  }

  test("verifySigner runs the check for a remote signer, logs it, and does nothing for a local key", async () => {
    const lines: string[] = [];
    const config = loadSignerConfig({ EVM_SIGNER: "remote", EVM_SIGNER_URL: service.url, EVM_SIGNER_ADDRESS: ACCOUNT.address, EVM_SIGNER_PROTOCOL: "web3signer" });
    await verifySigner(config, (line) => lines.push(line));
    expect(service.seen).toHaveLength(1);
    expect(lines.join("\n")).toContain(ACCOUNT.address);
    expect(lines.join("\n")).not.toContain(service.url);

    service.control.key = OTHER;
    await failure(verifySigner(config, (line) => lines.push(line)));

    const local = loadSignerConfig({ EVM_SIGNER: "env", EVM_PRIVATE_KEY: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" });
    service.seen.length = 0;
    await verifySigner(local, (line) => lines.push(line));
    expect(service.seen).toHaveLength(0);
    await verifySigner({ mode: "prepare-only", notices: [] }, (line) => lines.push(line));
  });
});

describe("remote signer: configuration", () => {
  const good = { EVM_SIGNER: "remote", EVM_SIGNER_URL: "http://127.0.0.1:9000/rpc/v1", EVM_SIGNER_ADDRESS: ACCOUNT.address.toLowerCase(), EVM_SIGNER_PROTOCOL: "web3signer" };

  function refusal(env: NodeJS.ProcessEnv): EvmError {
    try {
      loadSignerConfig(env);
    } catch (error) {
      expect(error).toBeInstanceOf(EvmError);
      expect((error as EvmError).code).toBe("SIGNER_CONFIG_INVALID");
      return error as EvmError;
    }
    throw new Error("expected the configuration to be refused");
  }

  test("a complete configuration signs for the checksummed account and describes the protocol, not the URL", () => {
    for (const protocol of ["web3signer", " Clef "]) {
      const config = loadSignerConfig({ ...good, EVM_SIGNER_PROTOCOL: protocol });
      if (config.mode !== "signing") throw new Error("expected a signer");
      expect(config.signer.backend).toBe("remote");
      expect(config.signer.address()).toBe(ACCOUNT.address);
      expect(config.signer.describe()).toContain(protocol.trim().toLowerCase() === "clef" ? "Clef" : "Web3Signer");
      expect(config.signer.describe()).not.toContain("127.0.0.1");
    }
  });

  test("each setting is required, and the refusal names it", () => {
    for (const [name, wanted] of [["EVM_SIGNER_URL", "EVM_SIGNER_URL"], ["EVM_SIGNER_ADDRESS", "EVM_SIGNER_ADDRESS"], ["EVM_SIGNER_PROTOCOL", "EVM_SIGNER_PROTOCOL"]]) {
      for (const value of [undefined, "", "  "]) {
        const env: NodeJS.ProcessEnv = { ...good, [name]: value };
        expect(refusal(env).detail).toContain(`needs ${wanted}`);
      }
    }
  });

  test("a URL must be http on this machine or https, and is never quoted back", () => {
    const secret = "SIGNERTOKEN0123456789";
    for (const url of [`https://user:%zz${secret}@signer.example/${secret}`, `ftp://user:${secret}@signer.example/${secret}`, `ws://signer.example/${secret}`, `http://signer.example/${secret}`, `http://192.168.1.5/${secret}`, `not a url ${secret}`, `//signer.example/${secret}`]) {
      const error = refusal({ ...good, EVM_SIGNER_URL: url });
      expect(error.message, url).not.toContain(secret);
      expect(error.message, url).not.toContain("signer.example");
    }
    for (const url of ["http://127.0.0.1:9000", "http://localhost:9000/rpc", "http://[::1]:9000", "https://signer.example/rpc/v1", `https://user:${secret}@signer.example/${secret}`]) {
      expect(loadSignerConfig({ ...good, EVM_SIGNER_URL: url }).mode, url).toBe("signing");
    }
  });

  test("a URL that does not parse is refused with an example at the service's root", () => {
    const next = refusal({ ...good, EVM_SIGNER_URL: "127.0.0.1:9000" }).next;
    expect(next).toContain("http://127.0.0.1:9000 for Web3Signer or http://127.0.0.1:8550 for Clef");
    expect(next).not.toContain("/rpc/");
  });

  test("the account must be an address, and a mixed-case one must carry a valid checksum", () => {
    const wrongCase = ACCOUNT.address.replace(/[a-f]/, (letter) => letter.toUpperCase());
    for (const address of ["0x1234", "nonsense", ACCOUNT.address.slice(2), `${ACCOUNT.address}00`, wrongCase === ACCOUNT.address ? ACCOUNT.address.toUpperCase().replace("0X", "0x").replace(/[A-F]/, (l) => l.toLowerCase()) : wrongCase]) {
      const error = refusal({ ...good, EVM_SIGNER_ADDRESS: address });
      expect(error.detail).toContain("EVM_SIGNER_ADDRESS");
      expect(error.message).not.toContain(address);
    }
    expect(getAddress(ACCOUNT.address)).toBe(ACCOUNT.address);
  });

  test("a protocol other than the two is refused without being echoed", () => {
    for (const protocol of ["ethsigner", "clef2", "http", "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"]) {
      const error = refusal({ ...good, EVM_SIGNER_PROTOCOL: protocol });
      expect(error.detail).toContain("is not web3signer or clef");
      expect(error.message).not.toContain(protocol);
    }
  });

  test("a remote signer also carries the signing policy, and a key in the environment is not read", () => {
    const config = loadSignerConfig({ ...good, EVM_PRIVATE_KEY: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", EVM_SIGNING_POLICY: "strict" });
    if (config.mode !== "signing") throw new Error("expected a signer");
    expect(config.policy.mode).toBe("strict");
    expect(config.signer.address()).toBe(ACCOUNT.address);
  });
});

describe("remote signer: the URL is a secret", () => {
  const saved = process.env.EVM_SIGNER_URL;
  afterAll(() => {
    if (saved === undefined) delete process.env.EVM_SIGNER_URL;
    else process.env.EVM_SIGNER_URL = saved;
  });

  test("redactSecrets removes EVM_SIGNER_URL in whole and in part", () => {
    process.env.EVM_SIGNER_URL = "https://operator:PASSWORD98765@signer.example:8443/v1/TOKEN0123456789abcdef?api_key=QUERYSECRET4321";
    const out = redactSecrets(
      "failed: https://operator:PASSWORD98765@signer.example:8443/v1/TOKEN0123456789abcdef?api_key=QUERYSECRET4321 then /v1/TOKEN0123456789abcdef and QUERYSECRET4321 and PASSWORD98765",
    );
    for (const secret of ["PASSWORD98765", "TOKEN0123456789abcdef", "QUERYSECRET4321", "signer.example"]) expect(out).not.toContain(secret);
    expect(out).toContain("EVM_SIGNER_URL");
  });

  test("a failure while signing never carries the URL", async () => {
    const url = `${service.origin}/v1/TOKEN0123456789abcdef`;
    service.control.status = 500;
    process.env.EVM_SIGNER_URL = url;
    const error = await failure(signerFor("clef", { url }).signTransaction(eip1559));
    expect(redactSecrets(error.message)).not.toContain("TOKEN0123456789abcdef");
    expect(error.message).not.toContain("TOKEN0123456789abcdef");
  });
});
