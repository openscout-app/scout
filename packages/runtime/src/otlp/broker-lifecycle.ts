import { join } from "node:path";
import type { startOtlpReceiver } from "./receiver.js";

export type OtlpReceiverHandle = Awaited<ReturnType<typeof startOtlpReceiver>>;

export function isBrokerOtlpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const disabled = env.OPENSCOUT_OTLP_DISABLED?.trim().toLowerCase();
  if (disabled === "1" || disabled === "true") return false;
  const enabled = env.OPENSCOUT_OTLP_ENABLED?.trim().toLowerCase();
  if (enabled === "0" || enabled === "false") return false;
  return true;
}

export async function startBrokerOtlpReceiver(
  controlHome: string,
  env: NodeJS.ProcessEnv = process.env,
  warn: () => void = () => console.warn("[openscout-runtime] OTLP receiver unavailable; telemetry disabled"),
): Promise<OtlpReceiverHandle | undefined> {
  if (!isBrokerOtlpEnabled(env)) return undefined;
  try {
    const { startOtlpReceiver, resolveOtlpPort } = await import("./index.js");
    const { createOtlpHubBridge } = await import("./hub-bridge.js");
    let hubBridge;
    try { hubBridge = createOtlpHubBridge(env); }
    catch { console.warn("[openscout-runtime] OTLP Hub forwarding disabled: check enrollment, consent and Hub token"); }
    return await startOtlpReceiver({
      hubBridge,
      databasePath: join(controlHome, "otel-observations.sqlite"),
      port: resolveOtlpPort(env.OPENSCOUT_OTLP_PORT),
    });
  } catch { warn(); return undefined; }
}
