// Loaded in a fresh process. Never import the daemon into the load generator.
import type { KernelTarget } from "./target.js";

if (!process.send || !process.env.PERF_ROOT) throw new Error("Run via perf:soak");
const report = () => {
  const { rss, heapUsed } = process.memoryUsage();
  process.send?.({ rss, heapUsed });
};
setInterval(report, 200);
process.on("disconnect", () => process.exit());
if (process.env.PERF_MODULE) {
  const target: KernelTarget = (await import(process.env.PERF_MODULE)).default;
  await target.start({ root: process.env.PERF_ROOT, port: Number(process.env.OPENSCOUT_BROKER_PORT) });
} else {
  await import("../broker-daemon.js");
}
report();
