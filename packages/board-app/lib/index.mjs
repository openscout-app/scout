// @openscout/vb-mcp-app — server-side entry (Node). The browser component is dist/board-viewer.mjs.
export { createBoardAdapter, createMemoryAdapter, resolveMode, SERVE_URL } from "./adapter.mjs";
export { blocks, createBlockRegistry, registerBlockRenderer, renderBlock, summarizeBlock, renderTask, summarizeTask, ui, esc } from "./blocks.mjs";
export * from "./view-model.mjs";
export { buildTools, APP_RESOURCE, ENTRY_TITLE } from "./tools.mjs";
export { seedDemoBoard } from "./demo.mjs";
export { createClaimStore, createHeartbeat, defaultClaimsFile, claimKey } from "./claim-store.mjs";
export { createTaskService, TaskError, summarizeTaskMessage, leaseSeconds, labelObject } from "./tasks.mjs";
export { TASK_TOOLS } from "./tools.mjs";
