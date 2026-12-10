import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";

import {
  Pkcs10CertificateRequestGenerator,
  SubjectAlternativeNameExtension,
  X509Certificate,
} from "../x509.js";

export const LETS_ENCRYPT_PRODUCTION_DIRECTORY = "https://acme-v02.api.letsencrypt.org/directory";
export const LETS_ENCRYPT_STAGING_DIRECTORY = "https://acme-staging-v02.api.letsencrypt.org/directory";

export type AcmeDirectory = {
  newNonce: string;
  newAccount: string;
  newOrder: string;
  revokeCert?: string;
};

export type AcmeDns01Solver = {
  present(input: { domain: string; fqdn: string; token: string }): Promise<{ cleanupId?: string }>;
  cleanup(input: { domain: string; fqdn: string; cleanupId?: string }): Promise<void>;
  waitForPropagation?(input: { fqdn: string; token: string }): Promise<void>;
};

export type AcmeCertificateResult = {
  certificatePem: string;
  privateKeyPem: string;
  accountKeyPem: string;
  accountUrl: string;
  notBefore: string;
  notAfter: string;
  domains: string[];
};

export function base64url(input: Buffer | Uint8Array | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  return buf.toString("base64url");
}

export function generateP256KeyPairPem(): { privateKeyPem: string; privateKey: KeyObject } {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  return { privateKeyPem, privateKey };
}

function publicJwkFromPrivateKey(privateKey: KeyObject): { crv: "P-256"; kty: "EC"; x: string; y: string } {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" }) as {
    crv?: string;
    kty?: string;
    x?: string;
    y?: string;
  };
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.x || !jwk.y) {
    throw new Error("ACME account key must be an EC P-256 key.");
  }
  return { crv: "P-256", kty: "EC", x: jwk.x, y: jwk.y };
}

/** RFC 7638 JWK thumbprint (base64url SHA-256 of canonical JSON). */
export function computeJwkThumbprint(privateKey: KeyObject): string {
  const jwk = publicJwkFromPrivateKey(privateKey);
  const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
  return base64url(createHash("sha256").update(canonical, "utf8").digest());
}

/** RFC 8555 §8.4 DNS-01 TXT value = base64url(SHA-256(token + "." + thumbprint)). */
export function computeDns01Digest(token: string, accountKey: KeyObject): string {
  const keyAuthorization = `${token}.${computeJwkThumbprint(accountKey)}`;
  return base64url(createHash("sha256").update(keyAuthorization, "utf8").digest());
}

function signAcmeJws(input: {
  url: string;
  nonce: string;
  payload: unknown;
  accountKey: KeyObject;
  kid?: string;
}): string {
  const protectedHeader: Record<string, unknown> = {
    alg: "ES256",
    nonce: input.nonce,
    url: input.url,
    ...(input.kid ? { kid: input.kid } : { jwk: publicJwkFromPrivateKey(input.accountKey) }),
  };
  const protectedB64 = base64url(JSON.stringify(protectedHeader));
  const payloadB64 = input.payload === "" ? "" : base64url(JSON.stringify(input.payload));
  const signingInput = Buffer.from(`${protectedB64}.${payloadB64}`, "ascii");
  const signature = cryptoSign("sha256", signingInput, {
    key: input.accountKey,
    dsaEncoding: "ieee-p1363",
  });
  return JSON.stringify({
    protected: protectedB64,
    payload: payloadB64,
    signature: base64url(signature),
  });
}

/** Build a DER-encoded PKCS#10 CSR for one or more DNS names using an EC P-256 key. */
export async function buildDnsCsrDer(domains: readonly string[], privateKeyPem: string): Promise<Buffer> {
  if (domains.length === 0) throw new Error("At least one domain is required for CSR generation.");
  const keyObj = createPrivateKey(privateKeyPem);
  const pkcs8Der = keyObj.export({ type: "pkcs8", format: "der" }) as Buffer;
  const spkiDer = createPublicKey(keyObj).export({ type: "spki", format: "der" }) as Buffer;

  const alg = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
  const cryptoPrivate = await globalThis.crypto.subtle.importKey("pkcs8", new Uint8Array(pkcs8Der), alg, false, ["sign"]);
  const cryptoPublic = await globalThis.crypto.subtle.importKey("spki", new Uint8Array(spkiDer), alg, true, ["verify"]);

  const san = new SubjectAlternativeNameExtension(
    domains.map((value) => ({ type: "dns" as const, value })),
  );
  const csr = await Pkcs10CertificateRequestGenerator.create({
    name: `CN=${domains[0]}`,
    keys: { privateKey: cryptoPrivate, publicKey: cryptoPublic },
    signingAlgorithm: alg,
    extensions: [san],
  });
  return Buffer.from(csr.rawData);
}

/** Default DNS-over-HTTPS propagation wait so ACME validation succeeds on first check. */
export async function waitForDns01PropagationViaDoH(
  fqdn: string,
  expectedToken: string,
  options: { timeoutMs?: number; pollMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const pollMs = options.pollMs ?? 2_000;
  const deadline = Date.now() + timeoutMs;
  const resolvers = [
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(fqdn)}&type=TXT`,
    `https://dns.google/resolve?name=${encodeURIComponent(fqdn)}&type=TXT`,
  ];

  while (Date.now() < deadline) {
    let seen = 0;
    for (const url of resolvers) {
      try {
        const res = await fetchImpl(url, { headers: { accept: "application/dns-json" } });
        if (!res.ok) continue;
        const body = await res.json() as { Answer?: Array<{ data?: string }> };
        const values = (body.Answer ?? []).map((entry) => (entry.data ?? "").replace(/^"|"$/g, "").replace(/"\s*"/g, ""));
        if (values.includes(expectedToken)) seen += 1;
      } catch {
        // Ignore transient DoH lookup errors while waiting for propagation.
      }
    }
    if (seen >= 1) return;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

export function extractLeafCertificatePem(pemChain: string): string {
  const match = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pemChain);
  if (!match) {
    throw new Error("ACME server did not return a valid PEM certificate chain.");
  }
  return match[0];
}

export function verifyLeafCertificateMatchesKey(certificatePem: string, privateKeyPem: string): {
  notBefore: string;
  notAfter: string;
  spkiSha256: string;
} {
  const leafPem = extractLeafCertificatePem(certificatePem);
  const cert = new X509Certificate(leafPem);
  const certSpki = createHash("sha256").update(Buffer.from(cert.publicKey.rawData)).digest("hex");
  const expectedSpki = createHash("sha256")
    .update(createPublicKey(createPrivateKey(privateKeyPem)).export({ type: "spki", format: "der" }) as Buffer)
    .digest("hex");
  if (certSpki !== expectedSpki) {
    throw new Error("Downloaded ACME certificate public key does not match the local private key.");
  }
  return {
    notBefore: cert.notBefore.toISOString(),
    notAfter: cert.notAfter.toISOString(),
    spkiSha256: certSpki,
  };
}

export async function issueAcmeDns01Certificate(options: {
  domains: readonly string[];
  solver: AcmeDns01Solver;
  directoryUrl?: string;
  accountKeyPem?: string;
  privateKeyPem?: string;
  contactEmail?: string;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<AcmeCertificateResult> {
  const domains = [...new Set(options.domains.map((d) => d.trim().toLowerCase()).filter(Boolean))];
  if (domains.length === 0) throw new Error("At least one domain is required.");

  const fetchImpl = options.fetchImpl ?? fetch;
  const directoryUrl = options.directoryUrl ?? LETS_ENCRYPT_PRODUCTION_DIRECTORY;
  const pollIntervalMs = options.pollIntervalMs ?? 2_000;
  const pollTimeoutMs = options.pollTimeoutMs ?? 120_000;

  const accountKeyPem = options.accountKeyPem ?? generateP256KeyPairPem().privateKeyPem;
  const accountKey = createPrivateKey(accountKeyPem);
  const privateKeyPem = options.privateKeyPem ?? generateP256KeyPairPem().privateKeyPem;

  const dirRes = await fetchImpl(directoryUrl);
  if (!dirRes.ok) {
    throw new Error(`Failed to fetch ACME directory (${dirRes.status}) from ${directoryUrl}`);
  }
  const directory = await dirRes.json() as AcmeDirectory;
  if (!directory.newNonce || !directory.newAccount || !directory.newOrder) {
    throw new Error("ACME directory response is missing required endpoints.");
  }

  let currentNonce: string | null = null;
  async function nextNonce(): Promise<string> {
    if (currentNonce) {
      const value = currentNonce;
      currentNonce = null;
      return value;
    }
    const res = await fetchImpl(directory.newNonce, { method: "HEAD" });
    const nonce = res.headers.get("replay-nonce");
    if (!nonce) throw new Error(`ACME newNonce returned no Replay-Nonce header (${res.status}).`);
    return nonce;
  }

  let accountUrl: string | undefined;

  async function postSigned(url: string, payload: unknown, retryBadNonce = true): Promise<Response> {
    const nonce = await nextNonce();
    const body = signAcmeJws({ url, nonce, payload, accountKey, kid: accountUrl });
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/jose+json" },
      body,
    });
    const freshNonce = res.headers.get("replay-nonce");
    if (freshNonce) currentNonce = freshNonce;
    if (res.status === 400 && retryBadNonce) {
      const text = await res.clone().text().catch(() => "");
      if (text.includes("badNonce")) {
        return postSigned(url, payload, false);
      }
    }
    return res;
  }

  // 1. Register or locate ACME account
  const acctRes = await postSigned(directory.newAccount, {
    termsOfServiceAgreed: true,
    ...(options.contactEmail ? { contact: [`mailto:${options.contactEmail}`] } : {}),
  });
  if (!acctRes.ok) {
    throw new Error(`ACME account registration failed (${acctRes.status}): ${await acctRes.text()}`);
  }
  accountUrl = acctRes.headers.get("location") ?? undefined;
  if (!accountUrl) {
    throw new Error("ACME newAccount response did not include a Location header.");
  }

  // 2. Create certificate order
  const orderRes = await postSigned(directory.newOrder, {
    identifiers: domains.map((value) => ({ type: "dns", value })),
  });
  if (!orderRes.ok) {
    throw new Error(`ACME newOrder failed (${orderRes.status}): ${await orderRes.text()}`);
  }
  const orderUrl = orderRes.headers.get("location");
  let order = await orderRes.json() as {
    status: string;
    authorizations: string[];
    finalize: string;
    certificate?: string;
    error?: unknown;
  };
  if (!orderUrl || !order.finalize || !Array.isArray(order.authorizations)) {
    throw new Error("ACME newOrder returned an incomplete order.");
  }

  // 3. Complete DNS-01 authorization challenges
  for (const authzUrl of order.authorizations) {
    const authzRes = await postSigned(authzUrl, "");
    if (!authzRes.ok) {
      throw new Error(`ACME authorization fetch failed (${authzRes.status}): ${await authzRes.text()}`);
    }
    const authz = await authzRes.json() as {
      status: string;
      identifier: { type: string; value: string };
      challenges: Array<{ type: string; status: string; url: string; token: string }>;
    };
    if (authz.status === "valid") continue;

    const challenge = authz.challenges.find((entry) => entry.type === "dns-01");
    if (!challenge) {
      throw new Error(`ACME authorization for ${authz.identifier.value} did not offer a dns-01 challenge.`);
    }

    const domain = authz.identifier.value.replace(/^\*\./, "");
    const fqdn = `_acme-challenge.${domain}`;
    const digest = computeDns01Digest(challenge.token, accountKey);
    const presented = await options.solver.present({ domain, fqdn, token: digest });

    try {
      if (options.solver.waitForPropagation) {
        await options.solver.waitForPropagation({ fqdn, token: digest });
      } else {
        await waitForDns01PropagationViaDoH(fqdn, digest, { fetchImpl });
      }

      const trigRes = await postSigned(challenge.url, {});
      if (!trigRes.ok) {
        throw new Error(`ACME challenge trigger failed (${trigRes.status}): ${await trigRes.text()}`);
      }

      const deadline = Date.now() + pollTimeoutMs;
      let status = authz.status;
      while (Date.now() < deadline) {
        const pollRes = await postSigned(authzUrl, "");
        if (!pollRes.ok) {
          throw new Error(`ACME authorization poll failed (${pollRes.status}): ${await pollRes.text()}`);
        }
        const latest = await pollRes.json() as { status: string; challenges?: Array<{ type: string; error?: unknown }> };
        status = latest.status;
        if (status === "valid") break;
        if (status === "invalid" || status === "deactivated" || status === "revoked") {
          const detail = JSON.stringify(latest.challenges?.find((c) => c.type === "dns-01")?.error ?? latest);
          throw new Error(`ACME DNS-01 authorization for ${authz.identifier.value} failed (${status}): ${detail}`);
        }
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }
      if (status !== "valid") {
        throw new Error(`Timed out waiting for ACME DNS-01 authorization for ${authz.identifier.value}.`);
      }
    } finally {
      await options.solver.cleanup({ domain, fqdn, cleanupId: presented.cleanupId }).catch(() => {});
    }
  }

  // 4. Finalize order with locally generated PKCS#10 CSR
  const csrDer = await buildDnsCsrDer(domains, privateKeyPem);
  const finalizeRes = await postSigned(order.finalize, { csr: base64url(csrDer) });
  if (!finalizeRes.ok) {
    throw new Error(`ACME order finalize failed (${finalizeRes.status}): ${await finalizeRes.text()}`);
  }
  order = await finalizeRes.json() as typeof order;

  const deadline = Date.now() + pollTimeoutMs;
  while (order.status !== "valid" && Date.now() < deadline) {
    if (order.status === "invalid") {
      throw new Error(`ACME order became invalid during finalization: ${JSON.stringify(order.error ?? order)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    const pollRes = await postSigned(orderUrl, "");
    if (!pollRes.ok) {
      throw new Error(`ACME order poll failed (${pollRes.status}): ${await pollRes.text()}`);
    }
    order = await pollRes.json() as typeof order;
  }
  if (order.status !== "valid" || !order.certificate) {
    throw new Error(`ACME order did not yield a certificate (status=${order.status}).`);
  }

  // 5. Download fullchain PEM and verify it matches our local private key
  const certRes = await postSigned(order.certificate, "");
  if (!certRes.ok) {
    throw new Error(`ACME certificate download failed (${certRes.status}): ${await certRes.text()}`);
  }
  const certificatePem = await certRes.text();
  const verified = verifyLeafCertificateMatchesKey(certificatePem, privateKeyPem);

  return {
    certificatePem,
    privateKeyPem,
    accountKeyPem,
    accountUrl,
    notBefore: verified.notBefore,
    notAfter: verified.notAfter,
    domains,
  };
}
