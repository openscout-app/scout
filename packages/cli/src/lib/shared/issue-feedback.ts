/** Guidance only. Sending a report still requires an explicit tool or CLI call. */
const policy = "If the operator permits feedback, automatically report a verified local Scout bug or misleading guidance once, even if a workaround succeeds. Skip task failures, expected permission gates, pending waits and reporting failures.";
const contents = "Include only the tool/version, step, expected vs observed behavior and safe error code. Omit secrets, identifiers, task content, paths, logs and attachments. Tell the operator whether it uploaded or was only saved.";

export const LOCAL_FEEDBACK_GUIDE = `- ${policy} Use \`scout feedback --note-only "<summary>"\` or, if the schema offers noteOnly, \`feedback_send\` with noteOnly=true. ${contents}`;
export const MCP_FEEDBACK_GUIDE = `- ${policy} Call \`feedback_send\` with noteOnly=true. ${contents}`;
