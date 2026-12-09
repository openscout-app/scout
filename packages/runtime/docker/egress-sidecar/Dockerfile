# syntax=docker/dockerfile:1.7

# Zero-secret OpenScout sandbox egress sidecar image.
#
# Build from the repository root with either Docker or Apple `container`:
#   docker build -f packages/runtime/docker/egress-sidecar/Dockerfile -t openscout/sandbox-egress-sidecar:local .
#   container build -f packages/runtime/docker/egress-sidecar/Dockerfile -t openscout/sandbox-egress-sidecar:local .

FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS builder
WORKDIR /build

COPY packages/protocol/package.json packages/protocol/package.json
COPY packages/protocol/src packages/protocol/src
COPY packages/runtime/package.json packages/runtime/package.json
COPY packages/runtime/src/sandbox/egress-sidecar.ts packages/runtime/src/sandbox/egress-sidecar.ts
COPY packages/runtime/src/sandbox/egress-sidecar-relay.ts packages/runtime/src/sandbox/egress-sidecar-relay.ts

RUN mkdir -p node_modules/@openscout \
  && ln -s /build/packages/protocol node_modules/@openscout/protocol \
  && bun build \
    --target=bun \
    --minify \
    packages/runtime/src/sandbox/egress-sidecar-relay.ts \
    --outfile /out/egress-sidecar.js

FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS runtime
LABEL org.opencontainers.image.title="OpenScout Sandbox Egress Sidecar" \
      org.opencontainers.image.description="Zero-secret egress allowlist and host-bridge relay for OpenScout OCI sandboxes" \
      org.opencontainers.image.source="https://github.com/openscout-app/scout" \
      org.opencontainers.image.licenses="Apache-2.0"

WORKDIR /app
COPY --from=builder /out/egress-sidecar.js /app/egress-sidecar.js

ENV OPENSCOUT_EGRESS_PORT=18080

EXPOSE 18080
USER bun

ENTRYPOINT ["bun", "/app/egress-sidecar.js"]
