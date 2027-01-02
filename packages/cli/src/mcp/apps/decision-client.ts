/**
 * The Decision card (`ui://scout/decision.html`), shown by `decision_read`.
 *
 * Renders Scout's standard Permission / Decision card (`permission-card.ts`):
 * - On live-frame hosts (Antigravity, Scout Desktop), progressively mounts
 *   the same-origin `/embed/permission` frame (`SessionPermissionCard`) for
 *   1-click approval while keeping `scout mcp` strictly read-only.
 * - On sandboxed hosts (Codex, Claude.ai) and offline, renders the identical
 *   standard-styled card natively with adaptive 2–6 choices, `Copy` / `Show all`,
 *   `scout_permission_review({ requestId })`, `Discuss`, and `Open in Scout`.
 */
import type { CallToolResult } from "./host-bridge.ts";
import { openCardLink } from "./work-link.ts";
import { Card, empty, header, noRuntime, resultText, runtimeUnavailable, skeleton } from "./card.ts";
import {
  createPermissionCardController,
  isOpenDecisionRecord,
  permissionInboxPath,
  renderStandardDecisionCard,
  type DecisionCardRecord,
} from "./permission-card.ts";
import { createLiveSync } from "./live-sync.ts";

let views: DecisionCardRecord[] | null = null;
let failure: { text: string; down: boolean } | null = null;

const card = new Card("Decision", draw);

async function refreshSnapshot(): Promise<void> {
  if (!card.can("tools")) return;
  try {
    const res = await card.call({ name: "scout_decisions_snapshot", arguments: { all: true } });
    if (!res.isError) {
      const sc = (res.structuredContent ?? {}) as { decisions?: DecisionCardRecord[]; decision?: DecisionCardRecord };
      views = Array.isArray(sc.decisions) ? sc.decisions : sc.decision ? [sc.decision] : [];
      failure = null;
      paint();
    }
  } catch {
    // Keep last snapshot if refresh fails.
  }
}

const ctrl = createPermissionCardController(card, {
  render: () => paint(),
  onDecided: () => void refreshSnapshot(),
});

function paint(): void {
  card.render();
  ctrl.syncEmbeds(document);
}

function draw(): string {
  if (failure) {
    if (failure.down) return noRuntime(card, "Decisions");
    return header("Decision") + empty("Scout could not read decisions.", failure.text) + card.footer(null, [openInbox()]);
  }
  if (!views) return header("Decision", null, "reading…") + skeleton(2);
  const open = views.filter(isOpenDecisionRecord);
  const shown = open[0] ?? (views.length === 1 ? views[0] : null);
  if (!shown) {
    return header("Decision") + empty("Nothing to decide.", "No operator asks are open.") + card.footer(null, [openInbox()]);
  }
  const settled = !isOpenDecisionRecord(shown);
  const more = open.length - (settled ? 0 : 1);
  const note = more > 0 ? `${more} more waiting` : null;
  const openUrl = card.page(permissionInboxPath(shown));

  return renderStandardDecisionCard(shown, {
    expanded: ctrl.expandedIds.has(shown.id),
    status: ctrl.statusById.get(shown.id) ?? null,
    canMessage: card.can("message"),
    canTools: card.can("tools"),
    openUrl: card.linkable(openUrl) ? openUrl : null,
    embedOrigin: card.web,
  }) + card.footer(note, [
    card.can("tools") && !settled ? { id: "refresh", label: "Refresh", run: () => refreshSnapshot() } : null,
    openInbox(shown),
  ]);
}

function openInbox(shown?: DecisionCardRecord) {
  const url = card.page(shown ? permissionInboxPath(shown) : "/inbox");
  return card.linkable(url) ? { id: "inbox", label: "Open inbox", run: () => openCardLink(card, url) } : null;
}

document.addEventListener("click", (event) => {
  if (views && ctrl.handleClick(event.target as HTMLElement | null, views)) {
    event.stopPropagation();
  }
});

const liveSync = createLiveSync(card, {
  fallbackDelayMs: () => (views?.some(isOpenDecisionRecord) ? 8_000 : 20_000),
  onDirty: async (dirty) => {
    if (dirty.includes("decisions") || dirty.includes("overview")) await refreshSnapshot();
  },
  onFallbackTick: async () => {
    if (views?.some(isOpenDecisionRecord)) await refreshSnapshot();
  },
});

document.addEventListener("visibilitychange", () => {
  if (document.hidden) liveSync.pause();
  else void refreshSnapshot().finally(() => liveSync.start());
});

card.start({
  result: (result: CallToolResult) => {
    if (result.isError) {
      failure = { text: resultText(result, 240) || "Scout did not answer.", down: runtimeUnavailable(result) };
    } else {
      failure = null;
      const sc = (result.structuredContent ?? {}) as { decisions?: DecisionCardRecord[]; decision?: DecisionCardRecord };
      views = Array.isArray(sc.decisions) ? sc.decisions : sc.decision ? [sc.decision] : [];
    }
    paint();
    liveSync.start();
  },
});
