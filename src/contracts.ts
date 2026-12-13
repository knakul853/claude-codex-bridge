const HANDOVER_LIMIT_BYTES = 4_000;
const IDENTIFIER_LIMIT_BYTES = 128;

export const SESSION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Codex thread ids are UUIDv7, whose version nibble SESSION_ID_PATTERN rejects.
export const THREAD_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const HANDOVER_DISPOSITIONS = [
  "ready_for_review",
  "needs_owner",
  "blocked",
  "failed",
] as const;

export type HandoverDisposition = (typeof HANDOVER_DISPOSITIONS)[number];
export type DeliveryStatus = "pending" | "delivered" | "unknown";

export interface AgentHandover {
  disposition: HandoverDisposition;
  summary: string;
}

export interface BridgeManifest {
  schemaVersion: 1;
  sessionId: string;
  ownerThreadId: string;
  name?: string;
  gitCommonDir: string;
  createdAt: string;
  /** When this session was last resumed in place. A handover delivered before
   * it belongs to a turn that is over, not to the one now running. */
  resumedAt?: string;
}

export interface DeliveryRecord {
  schemaVersion: 1;
  eventId: string;
  sessionId: string;
  status: DeliveryStatus;
  updatedAt: string;
}

/** The worker turn a session's deliveries are counted against. */
export interface TurnRecord {
  schemaVersion: 1;
  sessionId: string;
  turnId: string;
}

/**
 * A collaboration between one Claude session and one Codex thread. Either side
 * may be absent while the pairing is still one-sided.
 */
export interface PeerLink {
  schemaVersion: 1;
  id: string;
  cwd: string;
  claudeSessionId?: string;
  codexThreadId?: string;
  /** Where this session's routing state lives, so cleanup finds it after the
   * worktree is gone. Absent on links recorded before it was written down. */
  gitCommonDir?: string;
  label?: string;
  createdAt: string;
  updatedAt: string;
}

export function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function boundedString(
  value: unknown,
  name: string,
  max = IDENTIFIER_LIMIT_BYTES,
  allowTextWhitespace = false,
): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    utf8Length(value) > max
  ) {
    throw new Error(
      `${name} must be a non-empty string of at most ${max} bytes`,
    );
  }
  if (hasUnsafeControl(value, allowTextWhitespace)) {
    throw new Error(`${name} contains a control character`);
  }
  return value;
}

/**
 * The one rule about control characters this package has. Terminal escape
 * sequences are the hazard; tab, line feed and carriage return are not, and a
 * prose field that refuses them refuses paragraphs. Identifiers stay strict — a
 * session id or a path spanning two lines is malformed, not formatted.
 *
 * It lives here, and the hook reads it from here, because the two used to be
 * separate rules that disagreed: the hook admitted a multi-line assistant
 * message and the handover parser then refused the summary inside it.
 */
export function hasUnsafeControl(
  value: string,
  allowTextWhitespace: boolean,
): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code > 0x1f && (code < 0x7f || code > 0x9f)) continue;
    if (
      allowTextWhitespace &&
      (code === 0x09 || code === 0x0a || code === 0x0d)
    )
      continue;
    return true;
  }
  return false;
}

export function parseSessionId(value: unknown): string {
  const sessionId = boundedString(value, "session id");
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error("session id must be a UUID");
  }
  return sessionId;
}

/**
 * No handover block was written at all. It is separate from every other parse
 * failure because the correction is: one asks for the block, the rest ask for a
 * different block, and telling an agent to emit what it already emitted is a
 * loop it cannot see the way out of.
 */
export class MissingHandoverError extends Error {
  constructor() {
    super("final response must contain exactly one agent_handover");
    this.name = "MissingHandoverError";
  }
}

const HANDOVER_OPEN = "<agent_handover>";
const HANDOVER_CLOSE = "</agent_handover>";

/**
 * Reads the handover off the end of the final response.
 *
 * The block closes the message by contract, so it is located from the end
 * rather than by scanning forward. A forward scan pairs the first opening tag
 * it sees with the real block's closing tag, and prose legitimately contains
 * that tag — most of all when the subject is this contract, which is exactly
 * when an agent quotes it. Everything in between then reaches JSON.parse and
 * fails on whatever punctuation the sentence happened to use.
 *
 * Two complete blocks are still refused. The opening tag alone may be
 * discussed; a closing tag before this block cannot be anything but a second
 * handover.
 */
export function parseHandover(message: string): AgentHandover {
  const end = message.trimEnd();
  if (!end.endsWith(HANDOVER_CLOSE)) {
    if (end.includes(HANDOVER_CLOSE)) {
      throw new Error("the agent_handover block must end the final response");
    }
    throw new MissingHandoverError();
  }
  const closeAt = end.length - HANDOVER_CLOSE.length;
  const openAt = end.lastIndexOf(HANDOVER_OPEN, closeAt);
  if (openAt < 0) {
    throw new MissingHandoverError();
  }
  if (end.slice(0, openAt).includes(HANDOVER_CLOSE)) {
    throw new Error("final response must carry exactly one agent_handover");
  }
  const payload = JSON.parse(
    end.slice(openAt + HANDOVER_OPEN.length, closeAt).trim(),
  ) as unknown;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("agent handover must be an object");
  }
  const record = payload as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "disposition,summary") {
    throw new Error(
      "agent handover must contain exact keys disposition and summary",
    );
  }
  if (
    !HANDOVER_DISPOSITIONS.includes(record.disposition as HandoverDisposition)
  ) {
    throw new Error("agent handover disposition is invalid");
  }
  // The summary is written for a person to read, so it may be laid out in
  // paragraphs; everything else about it stays as strict as an identifier.
  const summary = boundedString(
    record.summary,
    "agent handover summary",
    HANDOVER_LIMIT_BYTES,
    true,
  );
  return { disposition: record.disposition as HandoverDisposition, summary };
}

export function parseManifest(value: unknown): BridgeManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("bridge manifest must be an object");
  }
  const record = value as Record<string, unknown>;
  const allowed = [
    "createdAt",
    "gitCommonDir",
    "name",
    "ownerThreadId",
    "resumedAt",
    "schemaVersion",
    "sessionId",
  ];
  if (Object.keys(record).some((key) => !allowed.includes(key))) {
    throw new Error("bridge manifest contains an unknown field");
  }
  if (record.schemaVersion !== 1) {
    throw new Error("bridge manifest schema version is unsupported");
  }
  const manifest: BridgeManifest = {
    schemaVersion: 1,
    sessionId: parseSessionId(record.sessionId),
    ownerThreadId: boundedString(record.ownerThreadId, "owner thread id"),
    gitCommonDir: boundedString(
      record.gitCommonDir,
      "Git common directory",
      1_024,
    ),
    createdAt: boundedString(record.createdAt, "creation time"),
  };
  if (record.name !== undefined) {
    manifest.name = boundedString(record.name, "name", 128);
  }
  if (record.resumedAt !== undefined) {
    manifest.resumedAt = boundedString(record.resumedAt, "resume time");
  }
  return manifest;
}

export function parseDeliveryRecord(value: unknown): DeliveryRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("delivery record must be an object");
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).sort().join(",") !==
    "eventId,schemaVersion,sessionId,status,updatedAt"
  ) {
    throw new Error("delivery record has an invalid shape");
  }
  if (
    record.schemaVersion !== 1 ||
    !["pending", "delivered", "unknown"].includes(String(record.status))
  ) {
    throw new Error("delivery record has an unsupported value");
  }
  return {
    schemaVersion: 1,
    eventId: boundedString(record.eventId, "event id"),
    sessionId: parseSessionId(record.sessionId),
    status: record.status as DeliveryStatus,
    updatedAt: boundedString(record.updatedAt, "updated time"),
  };
}

export function parseTurnRecord(value: unknown): TurnRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("turn record must be an object");
  }
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).sort().join(",") !== "schemaVersion,sessionId,turnId"
  ) {
    throw new Error("turn record has an invalid shape");
  }
  if (record.schemaVersion !== 1) {
    throw new Error("turn record schema version is unsupported");
  }
  return {
    schemaVersion: 1,
    sessionId: parseSessionId(record.sessionId),
    turnId: boundedString(record.turnId, "turn id"),
  };
}

// codex queue accepts a session UUID or an exact session name, so a thread
// reference is validated as a bounded label rather than forced into a UUID.
export function parseThreadRef(value: unknown): string {
  return boundedString(value, "codex thread reference");
}

export function parsePeerLink(value: unknown): PeerLink {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("peer link must be an object");
  }
  const record = value as Record<string, unknown>;
  const allowed = [
    "claudeSessionId",
    "codexThreadId",
    "createdAt",
    "cwd",
    "gitCommonDir",
    "id",
    "label",
    "schemaVersion",
    "updatedAt",
  ];
  if (Object.keys(record).some((key) => !allowed.includes(key))) {
    throw new Error("peer link contains an unknown field");
  }
  if (record.schemaVersion !== 1) {
    throw new Error("peer link schema version is unsupported");
  }
  const link: PeerLink = {
    schemaVersion: 1,
    id: boundedString(record.id, "peer id"),
    cwd: boundedString(record.cwd, "peer directory", 1_024),
    createdAt: boundedString(record.createdAt, "creation time"),
    updatedAt: boundedString(record.updatedAt, "updated time"),
  };
  if (record.claudeSessionId !== undefined) {
    link.claudeSessionId = parseSessionId(record.claudeSessionId);
  }
  if (record.codexThreadId !== undefined) {
    link.codexThreadId = parseThreadRef(record.codexThreadId);
  }
  if (record.gitCommonDir !== undefined) {
    link.gitCommonDir = boundedString(
      record.gitCommonDir,
      "Git common directory",
      1_024,
    );
  }
  if (record.label !== undefined) {
    link.label = boundedString(record.label, "label", 128);
  }
  if (!link.claudeSessionId && !link.codexThreadId) {
    throw new Error("peer link must name a Claude session or a Codex thread");
  }
  return link;
}

export const HANDOVER_INSTRUCTION = `The Stop hook automatically sends this handover to your owner. Do not also send your final result with agentplus send, regardless of --kind. Use --kind ask or --kind fyi only for actionable mid-turn questions or progress that the owner needs before completion.
Finish your final response with exactly one block:
<agent_handover>{"disposition":"ready_for_review|needs_owner|blocked|failed","summary":"A concise, credential-free handover."}</agent_handover>
Do not put any text after that block.`;

export function withHandoverContract(prompt: string): string {
  const trimmed = prompt.trim();
  if (!trimmed || utf8Length(trimmed) > 64 * 1024) {
    throw new Error("prompt must contain 1 to 65536 UTF-8 bytes");
  }
  return `${trimmed}\n\n${HANDOVER_INSTRUCTION}`;
}
