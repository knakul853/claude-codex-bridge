import { expect, test } from "bun:test";
import type { BridgeManifest } from "../src/contracts";
import { type HookDependencies, handleHook } from "../src/hook";
import { NativeCommandError } from "../src/process";
import { readRepositoryStateIfRepo } from "../src/repository";

const sessionId = "55555555-5555-4555-8555-555555555555";
const manifest: BridgeManifest = {
  schemaVersion: 1,
  sessionId,
  ownerThreadId: "owner-thread",
  name: "Review worker",
  gitCommonDir: "/repo/.git",
  createdAt: "2026-09-09T00:00:00.000Z",
};

function dependencies(overrides: Partial<HookDependencies> = {}): {
  deps: HookDependencies;
  queued: string[];
} {
  const queued: string[] = [];
  const claimed = new Set<string>();
  const turns = { started: 0, current: undefined as string | undefined };
  return {
    queued,
    deps: {
      gitState: async () => ({
        commonDir: "/repo/.git",
        root: "/repo/example",
        branch: "codex/fix",
        head: "a".repeat(40),
        clean: false,
        changedFiles: ["src/fix.ts"],
      }),
      loadManifest: async () => manifest,
      currentSession: async () => sessionId,
      beginTurn: async () => {
        turns.started += 1;
        turns.current = `turn-${turns.started}`;
        return turns.current;
      },
      currentTurn: async () => turns.current,
      claimDelivery: async (_common, eventId) => {
        if (claimed.has(eventId)) return false;
        claimed.add(eventId);
        return true;
      },
      settleDelivery: async () => undefined,
      queue: async (_threadId, message) => {
        queued.push(message);
      },
      ...overrides,
    },
  };
}

test("blocks one malformed stop, then reports a bounded protocol failure", async () => {
  const { deps, queued } = dependencies();
  const input = {
    session_id: sessionId,
    cwd: "/repo/worktree",
    hook_event_name: "Stop",
    last_assistant_message: "done without a handover",
  };
  expect(await handleHook(input, deps)).toEqual({
    kind: "block",
    reason: "Emit the required final <agent_handover> JSON block.",
  });
  expect(queued).toHaveLength(0);
  expect(await handleHook({ ...input, stop_hook_active: true }, deps)).toEqual({
    kind: "allow",
  });
  expect(queued[0]).toContain("protocol_failure");
  expect(queued[0]).not.toContain("done without a handover");
});

test("a refused handover is corrected by name, not reported as a missing one", async () => {
  const { deps } = dependencies();
  const summary = "x".repeat(4_001);
  const result = await handleHook(
    {
      session_id: sessionId,
      cwd: "/repo/worktree",
      hook_event_name: "Stop",
      last_assistant_message: `<agent_handover>${JSON.stringify({ disposition: "ready_for_review", summary })}</agent_handover>`,
    },
    deps,
  );

  // The block was written; saying "emit the block" would send the agent back
  // to re-send exactly what was just refused.
  expect(result.kind).toBe("block");
  expect(result.kind === "block" && result.reason).toContain("was rejected");
  expect(result.kind === "block" && result.reason).toContain("4000 bytes");
});

test("delivers one structured handover with independently read Git state", async () => {
  const { deps, queued } = dependencies();
  const input = {
    session_id: sessionId,
    cwd: "/repo/worktree",
    hook_event_name: "Stop",
    last_assistant_message:
      'Work completed.\n\n<agent_handover>{"disposition":"ready_for_review","summary":"Fixed it; API_KEY=<fake>"}</agent_handover>\n',
  };
  expect(await handleHook(input, deps)).toEqual({ kind: "allow" });
  expect(await handleHook({ ...input, stop_hook_active: true }, deps)).toEqual({
    kind: "allow",
  });
  expect(queued).toHaveLength(1);
  expect(queued[0]).toContain('branch: "codex/fix"');
  expect(queued[0]).toContain("src/fix.ts");
  expect(queued[0]).toContain("[redacted]");
  expect(queued[0]).not.toContain("<fake>");
});

test("ignores unrelated native Claude sessions", async () => {
  const { deps, queued } = dependencies({
    loadManifest: async () => undefined,
  });
  expect(
    await handleHook(
      {
        session_id: sessionId,
        cwd: "/repo/worktree",
        hook_event_name: "StopFailure",
        error: "rate_limit",
      },
      deps,
    ),
  ).toEqual({ kind: "allow" });
  expect(queued).toHaveLength(0);
});

test("ignores a handover from the session its peer has superseded", async () => {
  const { deps, queued } = dependencies({
    currentSession: async () => "66666666-6666-4666-8666-666666666666",
  });
  expect(await handleHook(stop(handover), deps)).toEqual({ kind: "allow" });
  expect(queued).toHaveLength(0);
});

test("marks delivery unknown and does not retry when queueing fails", async () => {
  const settlements: string[] = [];
  const { deps } = dependencies({
    queue: async () => {
      throw new Error("uncertain transport");
    },
    settleDelivery: async (_common, _event, _session, status) => {
      settlements.push(status);
    },
  });
  const result = await handleHook(
    {
      session_id: sessionId,
      cwd: "/repo/worktree",
      hook_event_name: "StopFailure",
      error: "rate_limit",
    },
    deps,
  );
  expect(result.kind).toBe("allow");
  expect(result.kind === "allow" ? result.warning : undefined).toContain(
    "unknown",
  );
  expect(settlements).toEqual(["unknown"]);
});

const handover =
  '<agent_handover>{"disposition":"ready_for_review","summary":"Fixed the lifecycle bug."}</agent_handover>';

function stop(message: string, continuing = false) {
  return {
    session_id: sessionId,
    cwd: "/repo/worktree",
    hook_event_name: "Stop",
    ...(continuing ? { stop_hook_active: true } : {}),
    last_assistant_message: message,
  };
}

// A Stop hook rewrites the prose around an unchanged handover and the session
// stops again, which used to read as a second event because the whole message
// was hashed.
test("queues once when only the prose around the handover is rewritten", async () => {
  const { deps, queued } = dependencies();
  await handleHook(stop(`Committed as 736ed40.\n\n${handover}`), deps);
  await handleHook(
    stop(`Fixed and committed locally.\n\n${handover}`, true),
    deps,
  );
  expect(queued).toHaveLength(1);
});

test("queues one handover per session turn despite a rewritten summary or Git state", async () => {
  let head = "a".repeat(40);
  const { deps, queued } = dependencies({
    gitState: async () => ({
      commonDir: "/repo/.git",
      root: "/repo/example",
      branch: "codex/fix",
      head,
      clean: false,
      changedFiles: ["src/fix.ts"],
    }),
  });
  await handleHook(stop(`Done.\n\n${handover}`), deps);
  await handleHook(
    stop(
      'Done.\n\n<agent_handover>{"disposition":"blocked","summary":"Needs the owner."}</agent_handover>',
      true,
    ),
    deps,
  );
  head = "b".repeat(40);
  await handleHook(stop(`Done.\n\n${handover}`, true), deps);
  expect(queued).toHaveLength(1);

  await handleHook(stop(`Done.\n\n${handover}`), deps);
  expect(queued).toHaveLength(2);
});

test("hands over a new turn that no continue started", async () => {
  const { deps, queued } = dependencies();
  await handleHook(stop(handover), deps);
  await handleHook(
    stop(
      '<agent_handover>{"disposition":"ready_for_review","summary":"Answered the owner."}</agent_handover>',
    ),
    deps,
  );
  expect(queued).toHaveLength(2);
  expect(queued[1]).toContain("Answered the owner.");
});

test("delivers a valid handover after an earlier failure in the same turn", async () => {
  const { deps, queued } = dependencies();
  expect((await handleHook(stop("invalid"), deps)).kind).toBe("block");
  await handleHook(stop("invalid", true), deps);
  await handleHook(stop(handover, true), deps);
  await handleHook(stop(handover, true), deps);
  expect(queued).toHaveLength(2);
  expect(queued[0]).toContain("protocol_failure");
  expect(queued[1]).toContain("ready_for_review");
});

test("allows silently when the cwd is not inside a git repository", async () => {
  const { deps, queued } = dependencies({ gitState: async () => undefined });
  expect(
    await handleHook(
      { session_id: sessionId, cwd: "/tmp", hook_event_name: "Stop" },
      deps,
    ),
  ).toEqual({ kind: "allow" });
  expect(queued).toHaveLength(0);
});

test("allows silently when the session has no bridge manifest", async () => {
  const { deps, queued } = dependencies({
    loadManifest: async () => undefined,
  });
  expect(
    await handleHook(
      { session_id: sessionId, cwd: "/repo/example", hook_event_name: "Stop" },
      deps,
    ),
  ).toEqual({ kind: "allow" });
  expect(queued).toHaveLength(0);
});

test("only a not-a-repository failure is swallowed; other git failures stay loud", async () => {
  const failing = (detail: string) => ({
    run: async () => {
      throw new NativeCommandError("git", 128, detail);
    },
  });
  expect(
    await readRepositoryStateIfRepo(
      "/tmp",
      failing(
        "fatal: not a git repository (or any of the parent directories): .git",
      ),
    ),
  ).toBeUndefined();
  await expect(
    readRepositoryStateIfRepo(
      "/tmp",
      failing("fatal: detected dubious ownership"),
    ),
  ).rejects.toThrow("dubious ownership");
});
