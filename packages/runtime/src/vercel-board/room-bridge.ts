import { OperationError } from "../operations/define-operation.js";
import type { RoomMessageItem } from "../operations/room-convene.js";
import { BrokerVercelBoardService, VercelBoardServiceError } from "./service.js";

export interface VercelBoardRoomResolution {
  readonly connectionId: string;
  readonly channel: string;
  readonly conversationId: string;
  readonly title: string;
}

export interface VercelBoardRoomBridge {
  resolve(roomRef: string): VercelBoardRoomResolution | null;
  read(input: {
    connectionId: string;
    channel: string;
    limit: number;
    since?: number;
  }): Promise<readonly RoomMessageItem[]>;
  say(input: {
    connectionId: string;
    channel: string;
    body: string;
    replyToMessageId?: string;
    actorId: string;
    idempotencyKey?: string;
  }): Promise<{ messageId: string; createdAt: number }>;
}

/**
 * Adapt `BrokerVercelBoardService` to `RoomConveneService`'s board-backed
 * `rooms.read` / `rooms.say` bridge. Works identically for Scout-hosted
 * boards (`protocol`) and BYO Vercel team boards (`vercel_api`).
 */
export function createVercelBoardRoomBridge(
  service: Pick<BrokerVercelBoardService, "resolveBoardRoom" | "messages" | "postRoomMessage">,
): VercelBoardRoomBridge {
  const rethrow = (error: unknown): never => {
    if (error instanceof VercelBoardServiceError) {
      throw new OperationError(error.status, error.code, error.message, error.fix);
    }
    throw error;
  };

  return {
    resolve(roomRef: string): VercelBoardRoomResolution | null {
      return service.resolveBoardRoom(roomRef);
    },

    async read({ connectionId, channel, limit, since }): Promise<readonly RoomMessageItem[]> {
      try {
        const fetchLimit = since !== undefined ? Math.min(500, Math.max(limit * 4, 200)) : Math.min(500, Math.max(1, limit));
        const page = await service.messages({ connectionId, channel, limit: fetchLimit });
        const mapped: RoomMessageItem[] = [];
        for (const msg of page.messages) {
          if (msg.deleted) continue;
          const createdAt = msg.createdAt ?? 0;
          if (since !== undefined && createdAt <= since) continue;
          const actorId = msg.by?.scoutActorId ?? msg.by?.actor ?? "unknown";
          const actorName = msg.by?.profile
            ? `${msg.by.principal}+${msg.by.profile}`
            : msg.by?.actor ?? undefined;
          mapped.push({
            id: msg.id,
            actorId,
            ...(actorName ? { actorName } : {}),
            body: msg.text,
            createdAt,
            replyToMessageId: msg.replyTo ?? msg.re ?? null,
            class: msg.origin === "scout" ? "agent" : "status",
          });
        }
        return mapped.slice(-limit);
      } catch (error) {
        return rethrow(error);
      }
    },

    async say({ connectionId, channel, body, replyToMessageId, actorId, idempotencyKey }) {
      try {
        const posted = await service.postRoomMessage({
          connectionId,
          channel,
          text: body,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          actorId,
          ...(idempotencyKey ? { idempotencyKey } : {}),
        });
        const parsed = posted.message.createdAt ? Date.parse(posted.message.createdAt) : NaN;
        return {
          messageId: posted.message.id,
          createdAt: Number.isFinite(parsed) ? parsed : Date.now(),
        };
      } catch (error) {
        return rethrow(error);
      }
    },
  };
}
