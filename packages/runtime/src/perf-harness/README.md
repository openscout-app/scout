# Live performance harness

From the checkout root, with Bun 1.4.4+ and either Linux procfs or `lsof`:

```sh
bun run perf:soak -- --profile=smoke --save before.json
bun run perf:soak -- --profile=smoke --compare before.json
bun run perf:soak -- --profile=torture --duration=20 --kills=1
```

Stdout is JSON. The latency and baseline tables go to stderr. Scorecards
contain measurements, not message bodies, machine details or filesystem paths.
Keep local baselines out of source control. Compare the same workload and
machine, preferably without other builds running.

| Profile | Active seconds | Writers | Readers | SSE (including stalled) | Stalled | Kills |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| smoke | 5 | 2 | 2 | 4 | 1 | 0 |
| soak | 60 | 4 | 4 | 20 | 3 | 1 |
| torture | 120 | 8 | 8 | 100 | 10 | 3 |

Override with `--duration`, `--writers`, `--readers`, `--subscribers`, `--slow`
and `--kills`. Boot, recovery and verification add time outside the active
budget. A round ends with a partial HTTP POST still open and a complete POST
racing SIGKILL, except for the final round. This tests process crashes, not
power failure or a particular instruction inside a transaction.

The driver only launches its own child with a fresh home, local-only listener
and ephemeral port. Restarts reuse the same temporary state. The default target
is the broker daemon. It writes messages with request IDs, attempts against
real planned deliveries, terminal flights for a seeded offline invocation,
and open operator questions read back through the decision endpoint.
Its events endpoint is recent history, **not** resumable replay. The harness
does not invent cursors for it.

## Kernel adapter

Pass `--target <module.ts>` to load a trusted local module. See
[test-fixtures/kernel.ts](test-fixtures/kernel.ts) for a live SQLite example. Export a
default [KernelTarget](target.ts); module initialization must be side-effect
free because the driver imports it too. Only the child calls
`start({root,port})`. Start the server in that process on IPv4 loopback,
store all state under root and flush SSE headers or a comment on connect.
There is deliberately no option to point chaos at a running service.

The driver reads head, collection pages (conversations and room messages),
individual records, changes and the changes stream. The default command is
`{collection, record, idem}`; return `{seq, record}` with a stable record ID.
Point reads return the record or `{record}`. Use the optional `collection`,
`command`, `headers` and first-boot `setup` hooks to map names, encode
commands, authenticate or seed required parents. The fixture uses synthetic
large change frames to fill TCP windows quickly; it is not a performance
reference.

## Reading a run

- All successful timed JSON requests contribute to the payload high-water
  mark. Latencies are exact nearest-rank milliseconds, not sampled estimates.
  Verification reads are timed separately. Each restart checks **all** prior
  acknowledgements, so verification counts may exceed unique writes. Kernel
  checks compare returned records and sequence coverage; legacy checks compare
  IDs and operation-specific fields (body, status, summary or state).
- Samples include child RSS and JS heap, descriptor count, and aggregate SQLite
  and WAL bytes. RSS slope is least squares in decimal MB/min within rounds,
  excluding the drops from restarting. Short runs include startup growth;
  they cannot establish steady-state memory use.
- Healthy subscribers randomly disconnect and resume with Last-Event-ID when
  available. On 409/410 they discard the cursor and rebase at head. Paused
  subscribers stop TCP reads until a brief drain probe. `shed` counts observed
  server closes before client teardown, not inferred queue sizes. Zero means
  shedding was **not demonstrated**, especially on a short run. The live
  fixture test requires an observed close and continuing healthy traffic.
- Nonzero exit on transport/target failure, >1 GiB sampled RSS, silent healthy
  streams or gaps over three seconds, duplicate retry mismatch, missing or
  divergent writes, or payloads over 256 KiB. Against a baseline, missing
  operations, p99 above 1.5× baseline + 2 ms, peak RSS above 1.25× baseline,
  or slope above the nonnegative baseline + 100 MB/min also fail.
