import { afterEach, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { requestReview } from "../src/claude";
import type { CodexReviewClient } from "../src/codex";
import { type HookDependencies, handleHook } from "../src/hook";
import type { ProcessRunner } from "../src/process";
import {
  beginTurn,
  claimDelivery,
  currentTurn,
  loadManifest,
  saveManifest,
  settleDelivery,
} from "../src/state";

const roots: string[] = [];
const sessionId = "66666666-6666-4666-8666-666666666666";

afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

async function reviewFixture() {
  const root = (await Bun.$`mktemp -d /tmp/bridge-review.XXXXXX`.text()).trim();
  const commonDir = join(root, ".git");
  const worktree = join(root, "worker");
  roots.push(root);
  await mkdir(commonDir);
  await mkdir(worktree);
  const process: ProcessRunner = {
    async run(argv) {
      if (argv[0] === "claude") {
        return {
          stdout: JSON.stringify([
            { sessionId, cwd: worktree, state: "done", name: "Fix worker" },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      const command = argv.at(-1);
      if (command === "--show-toplevel")
        return { stdout: `${worktree}\n`, stderr: "", exitCode: 0 };
      if (command === "--git-common-dir")
        return { stdout: `${commonDir}\n`, stderr: "", exitCode: 0 };
      if (command === "--show-current")
        return { stdout: "fix/replay\n", stderr: "", exitCode: 0 };
      if (command === "HEAD")
        return { stdout: `${"a".repeat(40)}\n`, stderr: "", exitCode: 0 };
      if (command === "--porcelain")
        return { stdout: " M src/fix.ts\n", stderr: "", exitCode: 0 };
      throw new Error(`unexpected command: ${argv.join(" ")}`);
    },
  };
  const queued: Array<{ threadId: string; message: string }> = [];
  const counts = { created: 0 };
  const codex: CodexReviewClient = {
    async createTask(cwd, message) {
      expect(cwd).toBe(worktree);
      expect(message).toContain('branch: "fix/replay"');
      counts.created += 1;
      return {
        threadId: "01900000-0000-7000-8000-000000000001",
        response: "One correction is needed.",
      };
    },
    async queue(threadId, message) {
      queued.push({ threadId, message });
    },
  };
  const repository = {
    root,
    commonDir,
    branch: "dev",
    head: "b".repeat(40),
    clean: true,
    changedFiles: [],
  };
  return { commonDir, worktree, process, codex, queued, counts, repository };
}

function workerHook(fixture: { commonDir: string; worktree: string }) {
  const handovers: Array<{ threadId: string; message: string }> = [];
  const deps: HookDependencies = {
    gitState: async () => ({
      commonDir: fixture.commonDir,
      root: fixture.worktree,
      branch: "fix/replay",
      head: "a".repeat(40),
      clean: false,
      changedFiles: ["src/fix.ts"],
    }),
    loadManifest,
    currentSession: async () => sessionId,
    beginTurn,
    currentTurn,
    claimDelivery,
    settleDelivery,
    queue: async (threadId, message) => {
      handovers.push({ threadId, message });
    },
  };
  const stop = (summary: string, continuing = false) => ({
    session_id: sessionId,
    cwd: fixture.worktree,
    hook_event_name: "Stop",
    ...(continuing ? { stop_hook_active: true } : {}),
    last_assistant_message: `<agent_handover>${JSON.stringify({ disposition: "ready_for_review", summary })}</agent_handover>`,
  });
  return { deps, handovers, stop };
}

test("routes Claude review to a chosen or newly created Codex task and remembers it", async () => {
  const { process, codex, queued, counts, repository, worktree } =
    await reviewFixture();

  const chosen = await requestReview({
    sessionId,
    instructions: "Review this branch.",
    repository,
    ownerThreadId: "existing-owner",
    process,
    codex,
  });
  expect(chosen.manifest.ownerThreadId).toBe("existing-owner");
  expect(counts.created).toBe(0);
  expect(queued[0]?.message).toContain(`worktree: ${JSON.stringify(worktree)}`);
  expect(queued[0]?.message).toContain('branch: "fix/replay"');
  expect(queued[0]?.message).toContain("src/fix.ts");

  const fresh = await requestReview({
    sessionId,
    instructions: "Review again.",
    repository,
    newCodexTask: true,
    process,
    codex,
  });
  expect(fresh.manifest.ownerThreadId).toBe(
    "01900000-0000-7000-8000-000000000001",
  );
  expect(fresh.response).toBe("One correction is needed.");
  expect(counts.created).toBe(1);
  expect(queued).toHaveLength(1);

  const reused = await requestReview({
    sessionId,
    instructions: "One more review.",
    repository,
    process,
    codex,
  });
  expect(reused.manifest.ownerThreadId).toBe(fresh.manifest.ownerThreadId);
  expect(counts.created).toBe(1);
});

test("hands over the worker turn that follows a second review request", async () => {
  const fixture = await reviewFixture();
  const { deps, handovers, stop } = workerHook(fixture);
  const review = (instructions: string) =>
    requestReview({
      sessionId,
      instructions,
      repository: fixture.repository,
      ownerThreadId: "existing-owner",
      process: fixture.process,
      codex: fixture.codex,
    });

  await review("Review this branch.");
  await handleHook(stop("First pass."), deps);
  await review("Review the corrections.");
  await handleHook(stop("Corrections applied."), deps);

  expect(handovers).toHaveLength(2);
  expect(handovers[1]?.message).toContain("Corrections applied.");
});

test("a review requested inside a worker turn starts a fresh handover turn", async () => {
  const fixture = await reviewFixture();
  const { deps, handovers, stop } = workerHook(fixture);
  await requestReview({
    sessionId,
    instructions: "Review this branch.",
    repository: fixture.repository,
    ownerThreadId: "existing-owner",
    process: fixture.process,
    codex: fixture.codex,
  });
  await handleHook(stop("First pass."), deps);
  const routed = await loadManifest(fixture.commonDir, sessionId);
  if (!routed) throw new Error("manifest missing");
  await saveManifest({ ...routed, resumedAt: "2026-09-10T00:00:00.000Z" });

  const fresh = await requestReview({
    sessionId,
    instructions: "Review in a new task.",
    repository: fixture.repository,
    newCodexTask: true,
    process: fixture.process,
    codex: fixture.codex,
  });
  await handleHook(stop("Rerouted.", true), deps);

  expect(fresh.manifest.resumedAt).toBe("2026-09-10T00:00:00.000Z");
  expect(handovers).toHaveLength(2);
  expect(handovers[1]?.threadId).toBe(fresh.manifest.ownerThreadId);
});
