import { describe, expect, test } from "bun:test";
import { createPrivateKey, createPublicKey, generateKeyPairSync, verify as cryptoVerify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Pkcs10CertificateRequest,
  SubjectAlternativeNameExtension,
  X509CertificateGenerator,
} from "../x509.js";
import {
  computeDns01Digest,
  inspectLocalTlsStatus,
  isAllowedLocalTlsIp,
  provisionLocalTlsCertificate,
  revokeLocalTlsHost,
  type LocalTlsFrontDoorClient,
} from "./index.js";

async function makeMockAcmeHarness(options: {
  failChallenge?: boolean;
  certLifetimeDays?: number;
} = {}) {
  const caPair = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const caPrivDer = caPair.privateKey.export({ type: "pkcs8", format: "der" }) as Buffer;
  const caPubDer = caPair.publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const alg = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
  const caCryptoPriv = await globalThis.crypto.subtle.importKey("pkcs8", new Uint8Array(caPrivDer), alg, false, ["sign"]);
  const caCryptoPub = await globalThis.crypto.subtle.importKey("spki", new Uint8Array(caPubDer), alg, true, ["verify"]);

  const challengeToken = "acme-test-token-1234567890abcdef";
  let nonceSeq = 0;
  let accountPubKey: ReturnType<typeof createPublicKey> | null = null;
  let authzStatus: "pending" | "valid" | "invalid" = "pending";
  let orderStatus: "pending" | "ready" | "valid" = "pending";
  let issuedCertPem = "";
  let badNonceSent = false;

  const txtRecords = new Map<string, string>();
  const presentedTokens: string[] = [];
  const cleanedRecords: string[] = [];
  const releasedSlugs: string[] = [];
  let claims = 0;

  const frontDoor: LocalTlsFrontDoorClient = {
    async claim({ ipv4 }) {
      claims += 1;
      return {
        slug: "k7m2x9p4q1ab",
        hostname: "k7m2x9p4q1ab.local.oscout.net",
        ipv4,
        created: claims === 1,
      };
    },
    async presentDns01({ slug, token }) {
      const fqdn = `_acme-challenge.${slug}.local.oscout.net`;
      txtRecords.set(fqdn, token);
      presentedTokens.push(token);
      return { fqdn, recordId: `rec-${presentedTokens.length}` };
    },
    async cleanupDns01({ slug, recordId }) {
      const fqdn = `_acme-challenge.${slug}.local.oscout.net`;
      txtRecords.delete(fqdn);
      cleanedRecords.push(recordId ?? fqdn);
    },
    async releaseHost(slug) {
      releasedSlugs.push(slug);
    },
  };

  function nextNonceHeader() {
    nonceSeq += 1;
    return `nonce-${nonceSeq}`;
  }

  function decodeJws(rawBody: string): { protectedHeader: Record<string, unknown>; payload: unknown } {
    const jws = JSON.parse(rawBody) as { protected: string; payload: string; signature: string };
    const protectedHeader = JSON.parse(Buffer.from(jws.protected, "base64url").toString("utf8")) as Record<string, unknown>;
    if (protectedHeader.jwk) {
      accountPubKey = createPublicKey({ key: protectedHeader.jwk as Record<string, string>, format: "jwk" });
    }
    if (!accountPubKey) throw new Error("No account public key registered yet.");
    const ok = cryptoVerify(
      "sha256",
      Buffer.from(`${jws.protected}.${jws.payload}`, "ascii"),
      { key: accountPubKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(jws.signature, "base64url"),
    );
    if (!ok) throw new Error("Invalid ACME JWS signature.");
    const payload = jws.payload ? JSON.parse(Buffer.from(jws.payload, "base64url").toString("utf8")) : "";
    return { protectedHeader, payload };
  }

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();

    if (url === "https://acme.test/directory") {
      return Response.json({
        newNonce: "https://acme.test/nonce",
        newAccount: "https://acme.test/account",
        newOrder: "https://acme.test/order",
      });
    }
    if (url === "https://acme.test/nonce") {
      return new Response(null, { status: 200, headers: { "replay-nonce": nextNonceHeader() } });
    }

    const bodyText = typeof init?.body === "string" ? init.body : "";
    const { payload } = decodeJws(bodyText);

    if (url === "https://acme.test/account") {
      return Response.json(
        { status: "valid" },
        { status: 201, headers: { location: "https://acme.test/acct/1", "replay-nonce": nextNonceHeader() } },
      );
    }
    if (url === "https://acme.test/order") {
      if (!badNonceSent) {
        badNonceSent = true;
        return Response.json(
          { type: "urn:ietf:params:acme:error:badNonce" },
          { status: 400, headers: { "replay-nonce": nextNonceHeader() } },
        );
      }
      authzStatus = "pending";
      orderStatus = "pending";
      return Response.json(
        {
          status: orderStatus,
          authorizations: ["https://acme.test/authz/1"],
          finalize: "https://acme.test/order/1/finalize",
        },
        { status: 201, headers: { location: "https://acme.test/order/1", "replay-nonce": nextNonceHeader() } },
      );
    }
    if (url === "https://acme.test/authz/1") {
      return Response.json(
        {
          status: authzStatus,
          identifier: { type: "dns", value: "k7m2x9p4q1ab.local.oscout.net" },
          challenges: [
            {
              type: "dns-01",
              status: authzStatus,
              url: "https://acme.test/chall/1",
              token: challengeToken,
            },
          ],
        },
        { status: 200, headers: { "replay-nonce": nextNonceHeader() } },
      );
    }
    if (url === "https://acme.test/chall/1") {
      const present = txtRecords.get("_acme-challenge.k7m2x9p4q1ab.local.oscout.net");
      if (options.failChallenge || !present) {
        authzStatus = "invalid";
      } else {
        authzStatus = "valid";
        orderStatus = "ready";
      }
      return Response.json({ status: authzStatus }, { status: 200, headers: { "replay-nonce": nextNonceHeader() } });
    }
    if (url === "https://acme.test/order/1/finalize") {
      const csrB64 = (payload as { csr: string }).csr;
      const csrDer = Buffer.from(csrB64, "base64url");
      const csr = new Pkcs10CertificateRequest(csrDer);
      const validCsrSig = await csr.verify();
      if (!validCsrSig) throw new Error("CSR signature verification failed.");

      const now = Date.now();
      const lifetimeMs = (options.certLifetimeDays ?? 90) * 24 * 60 * 60 * 1_000;
      const cert = await X509CertificateGenerator.create({
        serialNumber: "01",
        subject: csr.subject,
        issuer: "CN=Mock Scout ACME CA",
        notBefore: new Date(now - 60_000),
        notAfter: new Date(now + lifetimeMs),
        signingAlgorithm: alg,
        publicKey: csr.publicKey,
        signingKey: caCryptoPriv,
        extensions: [
          new SubjectAlternativeNameExtension([{ type: "dns", value: "k7m2x9p4q1ab.local.oscout.net" }]),
        ],
      });
      issuedCertPem = cert.toString("pem") + "\n";
      orderStatus = "valid";
      return Response.json(
        {
          status: "valid",
          authorizations: ["https://acme.test/authz/1"],
          finalize: "https://acme.test/order/1/finalize",
          certificate: "https://acme.test/cert/1",
        },
        { status: 200, headers: { "replay-nonce": nextNonceHeader() } },
      );
    }
    if (url === "https://acme.test/cert/1") {
      return new Response(issuedCertPem, {
        status: 200,
        headers: { "content-type": "application/pem-certificate-chain", "replay-nonce": nextNonceHeader() },
      });
    }
    throw new Error(`Unexpected mock ACME request: ${method} ${url}`);
  }) as typeof fetch;

  return {
    frontDoor,
    fetchImpl,
    txtRecords,
    presentedTokens,
    cleanedRecords,
    releasedSlugs,
    challengeToken,
    caCryptoPub,
  };
}

describe("local-tls ACME v2 DNS-01 provisioning", () => {
  test("allows only loopback, RFC1918 LAN, and Tailscale CGNAT IPv4 addresses", () => {
    for (const allowed of ["127.0.0.1", "10.0.0.5", "172.16.0.1", "172.31.255.254", "192.168.1.42", "100.64.0.1", "100.115.12.115", "100.127.255.254"]) {
      expect(isAllowedLocalTlsIp(allowed), allowed).toBe(true);
    }
    for (const denied of ["8.8.8.8", "1.1.1.1", "127.0.0.2", "172.15.0.1", "172.32.0.1", "100.63.255.255", "100.128.0.1", "not-an-ip", "256.0.0.1"]) {
      expect(isAllowedLocalTlsIp(denied), denied).toBe(false);
    }
  });

  test("provisions cert end-to-end, verifies SPKI + permissions, cleans up TXT, is idempotent, renews when due, and revokes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openscout-local-tls-"));
    try {
      const mock = await makeMockAcmeHarness({ certLifetimeDays: 90 });

      const dry = await provisionLocalTlsCertificate({
        nodeId: "node-test-1",
        ipv4: "100.115.12.115",
        supportDirectory: dir,
        acmeDirectoryUrl: "https://acme.test/directory",
        dryRun: true,
        client: mock.frontDoor,
        fetchImpl: mock.fetchImpl,
      });
      expect(dry.action).toBe("dry_run");
      expect(mock.presentedTokens).toHaveLength(0);

      const result = await provisionLocalTlsCertificate({
        nodeId: "node-test-1",
        ipv4: "100.115.12.115",
        supportDirectory: dir,
        acmeDirectoryUrl: "https://acme.test/directory",
        client: mock.frontDoor,
        fetchImpl: mock.fetchImpl,
        waitForPropagation: async () => {},
        pollIntervalMs: 1,
      });

      expect(result.action).toBe("provisioned");
      expect(result.hostname).toBe("k7m2x9p4q1ab.local.oscout.net");
      expect(result.url).toBe("https://k7m2x9p4q1ab.local.oscout.net:43120");
      expect(result.daysRemaining).toBeGreaterThanOrEqual(89);
      expect(existsSync(result.certPath)).toBe(true);
      expect(existsSync(result.keyPath)).toBe(true);
      expect(statSync(result.keyPath).mode & 0o777).toBe(0o600);
      // DNS-01 TXT record must be cleaned up after issuance.
      expect(mock.presentedTokens).toHaveLength(1);
      expect(mock.cleanedRecords).toEqual(["rec-1"]);
      expect(mock.txtRecords.size).toBe(0);

      // Verify digest presented matches RFC 8555 DNS-01 digest of persisted account key.
      const accountKey = createPrivateKey(readFileSync(join(dir, "local-tls", "account.key.pem"), "utf8"));
      expect(mock.presentedTokens[0]).toBe(computeDns01Digest(mock.challengeToken, accountKey));

      // Idempotent second call skips ACME while cert has >30 days remaining.
      const second = await provisionLocalTlsCertificate({
        nodeId: "node-test-1",
        ipv4: "100.115.12.115",
        supportDirectory: dir,
        acmeDirectoryUrl: "https://acme.test/directory",
        client: mock.frontDoor,
        fetchImpl: mock.fetchImpl,
        waitForPropagation: async () => {},
      });
      expect(second.action).toBe("unchanged");
      expect(mock.presentedTokens).toHaveLength(1);

      // Status inspection with mock DNS lookup confirms resolution and validity.
      const status = await inspectLocalTlsStatus({
        supportDirectory: dir,
        checkDns: true,
        lookupImpl: async () => ({ address: "100.115.12.115" }),
      });
      expect(status).toMatchObject({
        configured: true,
        valid: true,
        needsRenewal: false,
        hostname: "k7m2x9p4q1ab.local.oscout.net",
        ipv4: "100.115.12.115",
        dnsCheck: { ok: true, resolvedAddress: "100.115.12.115" },
      });

      // Renewal triggers automatically when clock advances inside the 30-day window.
      const futureMs = Date.now() + 70 * 24 * 60 * 60 * 1_000;
      const renewed = await provisionLocalTlsCertificate({
        nodeId: "node-test-1",
        ipv4: "100.115.12.115",
        supportDirectory: dir,
        acmeDirectoryUrl: "https://acme.test/directory",
        client: mock.frontDoor,
        fetchImpl: mock.fetchImpl,
        waitForPropagation: async () => {},
        pollIntervalMs: 1,
        now: () => futureMs,
      });
      expect(renewed.action).toBe("renewed");
      expect(mock.presentedTokens).toHaveLength(2);
      expect(mock.cleanedRecords).toEqual(["rec-1", "rec-2"]);

      // Revoke releases remote DNS record and removes local cert/key/state.
      const revoked = await revokeLocalTlsHost({ supportDirectory: dir, client: mock.frontDoor });
      expect(revoked).toEqual({
        released: true,
        slug: "k7m2x9p4q1ab",
        hostname: "k7m2x9p4q1ab.local.oscout.net",
      });
      expect(mock.releasedSlugs).toEqual(["k7m2x9p4q1ab"]);
      expect(existsSync(result.certPath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("always cleans up DNS-01 TXT record even when ACME validation fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openscout-local-tls-fail-"));
    try {
      const mock = await makeMockAcmeHarness({ failChallenge: true });
      await expect(
        provisionLocalTlsCertificate({
          nodeId: "node-test-fail",
          ipv4: "127.0.0.1",
          supportDirectory: dir,
          acmeDirectoryUrl: "https://acme.test/directory",
          client: mock.frontDoor,
          fetchImpl: mock.fetchImpl,
          waitForPropagation: async () => {},
          pollIntervalMs: 1,
        }),
      ).rejects.toThrow("failed (invalid)");
      expect(mock.cleanedRecords).toEqual(["rec-1"]);
      expect(mock.txtRecords.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
