import { createHash, X509Certificate } from "node:crypto";

/** The §11.2 pin: SHA-256 hex of a SubjectPublicKeyInfo DER. */
export function tlsSpkiFingerprintFromDer(spkiDer: Buffer): string {
  return createHash("sha256").update(spkiDer).digest("hex");
}

/**
 * The §11.2 pin computed from a peer's *certificate* DER — the form the
 * pinning client (§11.4) observes on the wire. The pin is over the
 * SubjectPublicKeyInfo, not the certificate, so re-issuance never moves it.
 * Every peer request takes this path, so it parses with the native X.509
 * reader and leaves the certificate-writing library to identity creation.
 */
export function tlsSpkiFingerprintFromCertificateDer(certificateDer: Buffer): string {
  const { publicKey } = new X509Certificate(certificateDer);
  return tlsSpkiFingerprintFromDer(publicKey.export({ type: "spki", format: "der" }));
}

/**
 * The DNS name of a certificate that names exactly one plain host, as every
 * Scout certificate does (`node-<key>.openscout.mesh`). Null for any other
 * shape, including wildcards.
 */
export function certificateDnsName(certificateDer: Buffer): string | null {
  const match = /^DNS:([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i.exec(new X509Certificate(certificateDer).subjectAltName ?? "");
  return match?.[1] ?? null;
}
