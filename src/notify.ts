import {
  appendInbox,
  type InboxMessage,
  inboxLanePath,
  type MessageKind,
} from "./inbox";
import { redactText } from "./safety";
import {
  type ClaudeSession,
  findClaudeSessions,
  pushToSession,
} from "./sessions";

export const MESSAGE_LIMIT_BYTES = 1024 * 1024;

export interface NotifyInput {
  /** Claude session id to address. Omitted messages go to the broadcast lane. */
  to?: string;
  /** Resolve the addressee by the directory it is working in. */
  cwd?: string;
  /** Resolve the addressee by its human-visible Claude session title. */
  title?: string;
  /** Resolve the exact live Claude process. */
  pid?: number;
  from: string;
  message: string;
  /** Envelope fields; an id is generated when none is given. */
  id?: string;
  replyTo?: string;
  kind?: MessageKind;
  /** Also interrupt the live session over its socket, not just queue the lane. */
  push?: boolean;
  at?: () => string;
  home?: string;
  sessionsRoot?: string;
}

export interface NotifyResult {
  id: string;
  lane: string;
  /** Whether the message was recorded on the lane. */
  queued: boolean;
  sessionId?: string;
  pid?: number;
  title?: string;
  /**
   * Whether the socket took the nudge — not a delivery receipt. The addressee
   * holds a message attesting no permission mode while it bypasses prompts,
   * per its own `crossSessionInbound`. The lane is the durable record.
   */
  accepted?: boolean;
  detail?: string;
}

async function resolveTarget(
  input: NotifyInput,
): Promise<ClaudeSession | undefined> {
  if (!input.to && !input.cwd && !input.title && input.pid === undefined)
    return undefined;
  const matches = await findClaudeSessions(
    {
      ...(input.to ? { session: input.to } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.pid !== undefined ? { pid: input.pid } : {}),
    },
    input.sessionsRoot,
  );
  if (matches.length > 1) {
    throw new Error(
      `${matches.length} live Claude sessions match; address one with --to <session-id> or --pid <pid>`,
    );
  }
  return matches[0];
}

/**
 * Always records the message on the addressee's lane, then optionally nudges a
 * live session over its socket.
 *
 * The lane is the delivery, not a fallback. The socket acknowledges nothing, so a
 * clean write there proves only that it was accepted — never that the session
 * received it — and a socket-only send would lose the message outright if it were
 * dropped. Writing the lane first also means a stopped or restarting session
 * still finds the message waiting.
 */
export async function notifyClaude(input: NotifyInput): Promise<NotifyResult> {
  const message = redactText(input.message);
  if (!message.trim()) throw new Error("a notification needs a message");
  const bytes = new TextEncoder().encode(message).byteLength;
  if (bytes > MESSAGE_LIMIT_BYTES)
    throw new Error(
      `a notification is ${bytes} bytes, over the ${MESSAGE_LIMIT_BYTES}-byte limit; nothing was sent`,
    );
  const target = await resolveTarget(input);
  const addressee = target?.sessionId ?? input.to;
  const lane = inboxLanePath(addressee, input.home);
  const id = input.id ?? crypto.randomUUID();

  let queued = true;
  let laneDetail: string | undefined;
  try {
    await appendInbox(lane, {
      at: (input.at ?? (() => new Date().toISOString()))(),
      from: input.from,
      message,
      ...(addressee ? { to: addressee } : {}),
      id,
      ...(input.replyTo ? { reply_to: input.replyTo } : {}),
      ...(input.kind ? { kind: input.kind } : {}),
    } satisfies InboxMessage);
  } catch (error) {
    // A sandboxed sender may be denied the lane while still reaching the
    // socket. Losing the lane costs durability, so it is reported, but it must
    // not discard a message the other channel could still deliver.
    queued = false;
    laneDetail = `lane unavailable: ${error instanceof Error ? error.message : "write failed"}`;
  }

  const result: NotifyResult = {
    id,
    lane,
    queued,
    ...(addressee ? { sessionId: addressee } : {}),
    ...(target ? { pid: target.pid } : {}),
    ...(target?.title ? { title: target.title } : {}),
  };
  // Push on request, and also whenever the lane failed: it is then the only
  // channel left rather than a nudge.
  if (!input.push && queued) return result;
  if (!target) {
    const detail = [laneDetail, "no live session to interrupt"]
      .filter(Boolean)
      .join("; ");
    if (!queued) throw new Error(`${detail}. The message was not delivered`);
    return { ...result, accepted: false, detail };
  }
  const pushed = await pushToSession(
    target,
    message,
    5_000,
    input.sessionsRoot,
  );
  const detail = [laneDetail, pushed.detail].filter(Boolean).join("; ");
  if (!queued && !pushed.accepted) {
    throw new Error(`${detail}. The message was not delivered`);
  }
  return {
    ...result,
    accepted: pushed.accepted,
    ...(detail ? { detail } : {}),
  };
}
