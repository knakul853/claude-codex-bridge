const SENDER_LIMIT = 80;

function cleanSender(from: string): string {
  const cleaned = Array.from(from, (char) =>
    char.charCodeAt(0) <= 0x20 || char === '"' || char === "'" ? "" : char,
  )
    .join("")
    .slice(0, SENDER_LIMIT);
  return cleaned === "" ? "agent" : cleaned;
}

export function replyLine(from: string): string {
  return `Reply: agentplus send --to ${cleanSender(from)} --message "..."`;
}

/**
 * A delivered message ends with the one line the recipient needs to answer, which
 * also names the sender. A message that already says how to reply to that sender
 * is left alone, so the address never appears twice.
 */
export function labelPeerMessage(message: string, from: string): string {
  const sender = cleanSender(from);
  if (message.includes(`send --to ${sender}`)) return message;
  return `${message.trimEnd()}\n\n${replyLine(from)}`;
}
