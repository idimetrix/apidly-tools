export const MCP_VERSION = "0.1.27";
export const SERVER_NAME = "apidly-cloud";
/** Newest first. The server answers `initialize` with the client's version when it is listed, else with the first. */
export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
/** Longest tool result text sent back, in characters; the rest is cut with a note (keeps the model's context small). */
export const MAX_RESULT_CHARS = 60_000;
