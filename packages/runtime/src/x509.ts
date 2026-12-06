// @peculiar/x509 resolves its ASN.1 types through tsyringe, which needs the
// Reflect metadata polyfill before x509 loads. Import x509 from here, never
// directly, so every bundle that carries it (the mesh extension included)
// loads the polyfill first.
import "reflect-metadata";

export * from "@peculiar/x509";
