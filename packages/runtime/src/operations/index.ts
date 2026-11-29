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
  type RoomsConveneInput,
  type RoomsConveneOutput,
  type RoomsConveneStatusInput,
  type RoomsConveneStatusOutput,
} from "./room-convene.js";

import { ROOM_OPERATIONS } from "./room-convene.js";

/** All operations registered through `defineOperation` across HTTP, MCP, and CLI. */
export const DEFINED_OPERATIONS = [
  ...ROOM_OPERATIONS,
] as const;
