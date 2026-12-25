import { scoutBrokerPaths } from "@openscout/protocol";
import { announcementResult, requestScoutBrokerJson, type AnnouncementInput } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/client";

export async function sendAnnouncement(baseUrl: string, body: AnnouncementInput) {
  const result = await requestScoutBrokerJson<unknown>(baseUrl, scoutBrokerPaths.v1.announce, {
    method: "POST",
    body,
    socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
    signal: AbortSignal.timeout(20_000),
  });
  return announcementResult.parse(result);
}
