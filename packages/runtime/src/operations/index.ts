export {
  defineOperation,
  fieldNameToFlag,
  unwrapZodSchema,
  OperationError,
  type DefineOperationSpec,
  type OperationAnnotations,
  type OperationCliOption,
  type OperationCliSpec,
  type OperationDefinition,
  type OperationInput,
  type OperationOutput,
} from "./define-operation.js";

export {
  dispatchOperationHttp,
  parseOperationQueryParams,
  type OperationHandler,
  type OperationHandlerContext,
  type OperationHttpDispatchOptions,
} from "./http-adapter.js";

export {
  ROOMS_CONVENE_OPERATION,
  ROOMS_CONVENE_STATUS_OPERATION,
  ROOMS_READ_OPERATION,
  ROOMS_SAY_OPERATION,
  ROOM_OPERATIONS,
  RoomVenueSchema,
  RoomOnMissingSchema,
  RoomParticipantStatusSchema,
  RoomConveneStateSchema,
  RoomParticipantObjectSchema,
  RoomParticipantInputSchema,
  RoomBoardTargetSchema,
  RoomConveneParticipantRecordSchema,
  RoomConveneRecordSchema,
  RoomMessageItemSchema,
  normalizeRoomParticipant,
  type RoomVenue,
  type RoomOnMissing,
  type RoomParticipantStatus,
  type RoomConveneState,
  type RoomParticipantInput,
  type RoomParticipantSpec,
  type RoomBoardTarget,
  type RoomConveneParticipantRecord,
  type RoomConveneRecord,
  type RoomMessageItem,
  type RoomsConveneInput,
  type RoomsConveneOutput,
  type RoomsConveneStatusInput,
  type RoomsConveneStatusOutput,
  type RoomsReadInput,
  type RoomsReadOutput,
  type RoomsSayInput,
  type RoomsSayOutput,
} from "./room-convene.js";

export {
  AGENTS_CALL_OPERATION,
  AGENTS_CALL_STATUS_OPERATION,
  AGENTS_CALL_REPLY_OPERATION,
  AGENTS_CALL_OPERATIONS,
  AgentsCallViaSchema,
  AgentsCallStateSchema,
  AgentsCallAgentStateSchema,
  AgentsCallAgentRecordSchema,
  AgentsCallRecordSchema,
  type AgentsCallVia,
  type AgentsCallState,
  type AgentsCallAgentState,
  type AgentsCallAgentRecord,
  type AgentsCallRecord,
  type AgentsCallInput,
  type AgentsCallOutput,
  type AgentsCallStatusInput,
  type AgentsCallStatusOutput,
  type AgentsCallReplyInput,
  type AgentsCallReplyOutput,
} from "./agents-call.js";

import { ROOM_OPERATIONS } from "./room-convene.js";
import { AGENTS_CALL_OPERATIONS } from "./agents-call.js";

/** All operations registered through `defineOperation` across HTTP, MCP, and CLI. */
export const DEFINED_OPERATIONS = [
  ...ROOM_OPERATIONS,
  ...AGENTS_CALL_OPERATIONS,
] as const;
