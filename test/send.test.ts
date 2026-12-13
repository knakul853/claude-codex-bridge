import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodexReviewClient, CreatedCodexTask } from "../src/codex";
import { BridgeError } from "../src/errors";
import {
  appProcessName,
  autoSendAndResolve,
  autoSendScript,
  desktopThreadUrl,
  existingThreadUrl,
  openThreadInDesktop,
  openUrlArgv,
  readComposerSettings,
  resolveDelivery,
  resolveThread,
  resolveWorkspace,
  sendToThread,
  steerKeystroke,
  steerThread,
  watchForReply,
  workspaceWarning,
} from "../src/send";
import type {
  AssistantMessage,
  CodexThread,
  ThreadStore,
} from "../src/threads";
import {
  readAssistantMessages,
  resolveProject,
  rolloutSize,
  scanUserMessages,
} from "../src/threads";

function assistantLine(text: string): string {
  return JSON.stringify({
    type: "response_item",
    payload: { type: "message", role: "assistant", content: [{ text }] },
  });
}

function userLine(text: string): string {
  return JSON.stringify({
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
    },
  });
}

async function rolloutWith(texts: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "bridge-rollout-"));
  const path = join(dir, "rollout.jsonl");
  await writeFile(path, `${texts.map(assistantLine).join("\n")}\n`);
  return path;
}

function store(threads: CodexThread[]): ThreadStore {
  return {
    projects: () => [
      { id: "p1", name: "aurora-nuclei", roots: ["/repo/a", "/repo/b"] },
      { id: "p2", name: "other", roots: ["/repo/c"] },
    ],
    threads: (options) =>
      options?.roots
        ? threads.filter((t) => options.roots?.includes(t.cwd))
        : threads,
  };
}

function recordingClient(): CodexReviewClient & { sent: string[][] } {
  const sent: string[][] = [];
  return {
    sent,
    createTask: (): Promise<CreatedCodexTask> => {
      throw new Error("unused");
    },
    queue: async (threadId, message) => {
      sent.push([threadId, message]);
    },
  };
}

const thread = (over: Partial<CodexThread> = {}): CodexThread => ({
  id: "t1",
  label: "QA run",
  cwd: "/repo/a",
  updatedAtMs: 10,
  rolloutPath: null,
  ...over,
});

describe("readAssistantMessages", () => {
  test("returns assistant turns in order and ignores other events", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-rollout-"));
    const path = join(dir, "rollout.jsonl");
    await writeFile(
      path,
      [
        JSON.stringify({ type: "event_msg", payload: { type: "noise" } }),
        assistantLine("first"),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ text: "hi" }] },
        }),
        "not json at all",
        assistantLine("second"),
        "",
      ].join("\n"),
    );
    expect((await readAssistantMessages(path)).map((m) => m.text)).toEqual([
      "first",
      "second",
    ]);
  });
});

describe("scanUserMessages", () => {
  test("returns only user messages appended after the offset", async () => {
    const path = await rolloutWith(["earlier reply"]);
    await writeFile(path, `${userLine("before")}\n`, { flag: "a" });
    const offset = rolloutSize(path);
    await writeFile(
      path,
      `${assistantLine("reply")}\n${userLine("steered")}\n${userLine("partial")}`,
      { flag: "a" },
    );
    expect(await scanUserMessages(path, offset)).toEqual(["steered"]);
  });
});

describe("resolveProject", () => {
  test("matches case-insensitively", () => {
    const projects = store([]).projects();
    expect(resolveProject(projects, "AURORA-Nuclei").id).toBe("p1");
  });

  test("lists known projects when the name is unknown", () => {
    const projects = store([]).projects();
    expect(() => resolveProject(projects, "nope")).toThrow(/aurora-nuclei/);
  });
});

describe("resolveThread", () => {
  test("--latest picks the newest thread whose cwd is a project root", () => {
    const threads = [
      thread({ id: "newest", cwd: "/repo/b", updatedAtMs: 30 }),
      thread({ id: "older", cwd: "/repo/a", updatedAtMs: 20 }),
      thread({ id: "elsewhere", cwd: "/repo/c", updatedAtMs: 99 }),
    ];
    expect(
      resolveThread(store(threads), { project: "aurora-nuclei", latest: true })
        .id,
    ).toBe("newest");
  });

  test("explains what to do when the project has no persisted thread", () => {
    expect(() =>
      resolveThread(store([]), { project: "aurora-nuclei", latest: true }),
    ).toThrow(/has no thread yet/);
  });

  test("requires a destination", () => {
    expect(() => resolveThread(store([]), {})).toThrow(
      /--thread, --cwd, or --project/,
    );
  });

  test("addresses a directory Codex has no project row for", () => {
    const thread: CodexThread = {
      id: "t-unlisted",
      label: "platform work",
      cwd: "/repo/unlisted",
      updatedAtMs: 5,
      rolloutPath: null,
    };
    expect(
      resolveThread(store([thread]), { cwd: "/repo/unlisted", latest: true })
        .id,
    ).toBe("t-unlisted");
  });
});

describe("autoSendScript", () => {
  test("derives the System Events process name from the bundle path", () => {
    expect(appProcessName("/Applications/ChatGPT.app")).toBe("ChatGPT");
    expect(appProcessName("/Applications/Codex.app")).toBe("Codex");
  });

  test("refuses to type when something else holds focus", () => {
    const script = autoSendScript("ChatGPT");
    // A bare keystroke goes to whatever is frontmost, which is how a stray
    // return reaches the wrong window.
    expect(script).toContain("frontmost is true");
    expect(script).toContain('if frontApp is not "ChatGPT" then error');
  });

  test("addresses the keystroke to the process, not the screen", () => {
    expect(autoSendScript("ChatGPT")).toContain(
      'tell process "ChatGPT" to keystroke return',
    );
  });

  test("activates the app before typing into it", () => {
    expect(autoSendScript("ChatGPT")).toStartWith(
      'tell application "ChatGPT" to activate',
    );
  });
});

describe("workspaceWarning", () => {
  test("warns before sending that the workspace will be ignored", () => {
    // Measured: a registered root was ignored too, so registration is no defence.
    expect(
      workspaceWarning({ requestedWorkspace: "/repo/a", registered: true }),
    ).toMatch(/ignores the requested workspace/);
    expect(
      workspaceWarning({
        requestedWorkspace: "/repo/unlisted",
        registered: false,
      }),
    ).toMatch(/not a project root either/);
  });

  test("reports where the thread actually landed", () => {
    expect(
      workspaceWarning({
        requestedWorkspace: "/repo/wanted",
        registered: true,
        actualCwd: "/repo/elsewhere",
      }),
    ).toMatch(/opened \/repo\/elsewhere, not \/repo\/wanted/);
  });

  test("stays quiet when the thread landed where it was asked to", () => {
    expect(
      workspaceWarning({
        requestedWorkspace: "/repo/wanted",
        registered: true,
        actualCwd: "/repo/wanted",
      }),
    ).toBeUndefined();
  });
});

describe("openUrlArgv", () => {
  test("names the application so a stale handler cannot intercept the link", () => {
    expect(openUrlArgv("codex://x", "/Applications/ChatGPT.app")).toEqual([
      "open",
      "-a",
      "/Applications/ChatGPT.app",
      "codex://x",
    ]);
  });

  test("falls back to the default handler when no app is installed", () => {
    expect(openUrlArgv("codex://x", undefined)).toEqual(["open", "codex://x"]);
  });
});

describe("resolveWorkspace", () => {
  test("uses a directory directly and names the project when one owns it", () => {
    expect(resolveWorkspace(store([]), { cwd: "/repo/a" })).toEqual({
      root: "/repo/a",
      project: "aurora-nuclei",
      registered: true,
    });
  });

  test("marks a directory that belongs to no project as unregistered", () => {
    expect(resolveWorkspace(store([]), { cwd: "/repo/unlisted" })).toEqual({
      root: "/repo/unlisted",
      project: "(no codex project)",
      registered: false,
    });
  });

  test("falls back to a project's first root", () => {
    expect(resolveWorkspace(store([]), { project: "aurora-nuclei" })).toEqual({
      root: "/repo/a",
      project: "aurora-nuclei",
      registered: true,
    });
  });

  test("requires one of the two ways to name a workspace", () => {
    expect(() => resolveWorkspace(store([]), {})).toThrow(
      /--cwd or --project is required/,
    );
  });
});

describe("sendToThread", () => {
  test("queues the message and reports the thread it chose", async () => {
    const client = recordingClient();
    const result = await sendToThread(
      store([thread({ id: "t9" })]),
      client,
      { project: "aurora-nuclei", latest: true },
      "run the QA brief",
    );
    expect(client.sent).toEqual([["t9", "run the QA brief"]]);
    expect(result).toEqual({
      threadId: "t9",
      label: "QA run",
      delivery: "queue",
      timedOut: false,
    });
  });

  test("waits for a reply that appears after the message is queued", async () => {
    const path = await rolloutWith(["earlier reply"]);
    const client = recordingClient();
    const result = await sendToThread(
      store([thread({ rolloutPath: path })]),
      client,
      { thread: "t1" },
      "ping",
      {
        timeoutMs: 1_000,
        pollMs: 1,
        sleep: async () => {
          await writeFile(path, `${assistantLine("fresh reply")}\n`, {
            flag: "a",
          });
        },
      },
    );
    expect(result.reply).toBe("fresh reply");
    expect(result.timedOut).toBe(false);
  });

  test("reports a timeout instead of a stale reply", async () => {
    const path = await rolloutWith(["only the old reply"]);
    let clock = 0;
    const result = await sendToThread(
      store([thread({ rolloutPath: path })]),
      recordingClient(),
      { thread: "t1" },
      "ping",
      {
        timeoutMs: 10,
        pollMs: 1,
        now: () => (clock += 4),
        sleep: async () => {},
      },
    );
    expect(result.timedOut).toBe(true);
    expect(result.reply).toBeUndefined();
  });
});

describe("send by directory without a thread", () => {
  const userThreads = [
    thread({ id: "user-guardian", label: "Guardian review", updatedAtMs: 30 }),
    thread({ id: "user-older", label: "older work", updatedAtMs: 20 }),
  ];

  test("send --cwd without --new or --thread delivers nothing", async () => {
    const client = recordingClient();
    await expect(
      sendToThread(store(userThreads), client, { cwd: "/repo/a" }, "review"),
    ).rejects.toThrow(/send --new --cwd/);
    expect(client.sent).toEqual([]);
  });

  test("steer by directory refuses before opening the app", async () => {
    const ran: string[][] = [];
    await expect(
      steerThread(
        store(userThreads),
        {
          run: async (argv: string[]) => {
            ran.push(argv);
            return { stdout: "", stderr: "", exitCode: 0 };
          },
        },
        { project: "aurora-nuclei" },
        "review",
        {
          composerMs: 1,
          sleep: async () => {},
          app: "/Applications/Codex.app",
        },
      ),
    ).rejects.toThrow(/send --thread <id>/);
    expect(ran).toEqual([]);
  });

  test("the refusal lists the threads there so a caller can name one", () => {
    let refusal: unknown;
    try {
      resolveThread(store(userThreads), { cwd: "/repo/a" });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(BridgeError);
    expect((refusal as BridgeError).code).toBe("thread_not_named");
    expect((refusal as BridgeError).message).toContain(
      "user-guardian  Guardian review",
    );
    expect((refusal as BridgeError).message).toContain(
      "user-older  older work",
    );
  });

  test("--latest is the explicit opt-in to the newest thread there", async () => {
    const client = recordingClient();
    await sendToThread(
      store(userThreads),
      client,
      { cwd: "/repo/a", latest: true },
      "go",
    );
    expect(client.sent).toEqual([["user-guardian", "go"]]);
  });
});

describe("sender label on codex deliveries", () => {
  const labeled = (text: string) =>
    `${text}\n\nReply: agentplus send --to claude:abc --message "..."`;
  const runner = () => {
    const ran: string[][] = [];
    return {
      ran,
      run: async (argv: string[]) => {
        ran.push(argv);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
  };

  test("queue labels the message when a sender is given", async () => {
    const client = recordingClient();
    await sendToThread(
      store([thread({ id: "t1" })]),
      client,
      { thread: "t1" },
      "go",
      undefined,
      "claude:abc",
    );
    expect(client.sent).toEqual([["t1", `${labeled("go")}`]]);
  });

  test("steer labels the composer prompt", async () => {
    const path = await rolloutWith([]);
    const ran: string[][] = [];
    const process = {
      ran,
      run: async (argv: string[]) => {
        ran.push(argv);
        if (argv[0] === "osascript") {
          await writeFile(path, `${userLine(`${labeled("go")}`)}\n`, {
            flag: "a",
          });
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    await steerThread(
      store([thread({ id: "t1", rolloutPath: path })]),
      process,
      { thread: "t1" },
      "go",
      {
        composerMs: 1,
        pollMs: 1,
        sleep: async () => {},
        app: "/Applications/Codex.app",
        composer: {
          followUpQueueMode: "steer",
          composerEnterBehavior: "enter",
        },
      },
      undefined,
      "claude:abc",
    );
    expect(process.ran[0]?.at(-1)).toBe(
      existingThreadUrl("t1", `${labeled("go")}`),
    );
  });

  test("new thread labels the prefilled prompt", async () => {
    const process = runner();
    await openThreadInDesktop(
      store([]),
      process,
      { project: "aurora-nuclei" },
      "go",
      undefined,
      "claude:abc",
    );
    const url = new URL(process.ran[0]?.at(-1) ?? "");
    expect(url.searchParams.get("prompt")).toBe(`${labeled("go")}`);
  });
});

describe("openThreadInDesktop", () => {
  const opener = () => {
    const opened: string[][] = [];
    return {
      opened,
      run: async (argv: string[]) => {
        opened.push(argv);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
  };

  test("opens a desktop composer prefilled with the prompt", async () => {
    const runner = opener();
    const result = await openThreadInDesktop(
      store([]),
      runner,
      { project: "aurora-nuclei" },
      "run the QA brief",
    );
    expect(runner.opened[0]?.[0]).toBe("open");
    expect(result.requestedWorkspace).toBe("/repo/a");
    expect(result.awaitingSend).toBe(true);
    const url = new URL(runner.opened[0]?.at(-1) ?? "");
    expect(url.protocol).toBe("codex:");
    expect(url.searchParams.get("workspace")).toBe("/repo/a");
    expect(url.searchParams.get("prompt")).toBe("run the QA brief");
  });

  test("encodes newlines and spaces in the prompt", () => {
    const url = desktopThreadUrl("/repo/a", "line one\nline two");
    expect(url).toContain("prompt=line+one%0Aline+two");
    expect(new URL(url).searchParams.get("prompt")).toBe("line one\nline two");
  });

  test("rejects a root outside the project", async () => {
    await expect(
      openThreadInDesktop(
        store([]),
        opener(),
        { project: "aurora-nuclei", root: "/repo/c" },
        "brief",
      ),
    ).rejects.toThrow(/not a root of aurora-nuclei/);
  });
});

describe("auto send", () => {
  const runner = () => {
    const ran: string[][] = [];
    return {
      ran,
      run: async (argv: string[]) => {
        ran.push(argv);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
  };

  test("presses return and reports the thread that appeared", async () => {
    const existing = thread({ id: "old" });
    let created = false;
    const dynamicStore: ThreadStore = {
      projects: () => store([]).projects(),
      threads: () =>
        created
          ? [existing, thread({ id: "brand-new", cwd: "/repo/b" })]
          : [existing],
    };
    const process = runner();
    const result = await openThreadInDesktop(
      dynamicStore,
      process,
      { project: "aurora-nuclei" },
      "brief",
      {
        composerMs: 1,
        timeoutMs: 100,
        pollMs: 1,
        sleep: async () => {
          created = true;
        },
      },
    );
    expect(process.ran[0]?.[0]).toBe("open");
    expect(process.ran[1]?.[0]).toBe("osascript");
    expect(process.ran[1]?.[2]).toContain("keystroke return");
    expect(result.threadId).toBe("brand-new");
    expect(result.awaitingSend).toBe(false);
    expect(result.actualCwd).toBe("/repo/b");
  });

  test("presses return once more when no thread appeared after the first", async () => {
    let clock = 0;
    let presses = 0;
    const existing = thread({ id: "old" });
    const dynamicStore: ThreadStore = {
      projects: () => store([]).projects(),
      threads: () =>
        presses >= 2
          ? [existing, thread({ id: "brand-new", cwd: "/repo/b" })]
          : [existing],
    };
    const process = {
      ran: [] as string[][],
      run: async (argv: string[]) => {
        process.ran.push(argv);
        if (argv[0] === "osascript") presses += 1;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const result = await autoSendAndResolve(
      dynamicStore,
      process,
      new Set(["old"]),
      {
        composerMs: 1,
        timeoutMs: 10,
        pollMs: 1,
        sleep: async () => {},
        now: () => (clock += 4),
      },
      "Codex",
    );
    expect(presses).toBe(2);
    expect(result?.id).toBe("brand-new");
  });

  test("never repeats a keystroke it could not address to the app", async () => {
    let clock = 0;
    const process = {
      ran: [] as string[][],
      run: async (argv: string[]) => {
        process.ran.push(argv);
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const result = await autoSendAndResolve(
      store([thread({ id: "old" })]),
      process,
      new Set(["old"]),
      {
        composerMs: 1,
        timeoutMs: 10,
        pollMs: 1,
        sleep: async () => {},
        now: () => (clock += 4),
      },
    );
    expect(process.ran.filter((argv) => argv[0] === "osascript")).toHaveLength(
      1,
    );
    expect(result).toBeUndefined();
  });

  test("reports awaitingSend when no thread appears", async () => {
    let clock = 0;
    const result = await openThreadInDesktop(
      store([thread({ id: "old" })]),
      runner(),
      { project: "aurora-nuclei" },
      "brief",
      {
        composerMs: 1,
        timeoutMs: 10,
        pollMs: 1,
        sleep: async () => {},
        now: () => (clock += 4),
      },
    );
    expect(result.awaitingSend).toBe(true);
    expect(result.threadId).toBeUndefined();
  });

  test("skips the keystroke when auto send is not requested", async () => {
    const process = runner();
    const result = await openThreadInDesktop(
      store([]),
      process,
      { project: "aurora-nuclei" },
      "brief",
    );
    expect(process.ran.map((argv) => argv[0])).toEqual(["open"]);
    expect(result.awaitingSend).toBe(true);
  });
});

describe("watchForReply", () => {
  const msg = (text: string): AssistantMessage => ({ text, index: 1 });

  test("returns a turn appended after the offset it started from", async () => {
    let closed = false;
    let cancelled = false;
    const result = await watchForReply(
      thread({ rolloutPath: "/tmp/r.jsonl" }),
      {
        watch: (_p, onChange) => {
          queueMicrotask(() => onChange());
          return {
            close: () => {
              closed = true;
            },
          };
        },
        scan: async (_p, from) =>
          from === 100
            ? { messages: [], endOffset: 100 }
            : { messages: [msg("fresh")], endOffset: 200 },
        timer: () => ({
          cancel: () => {
            cancelled = true;
          },
        }),
      },
      1_000,
      50,
    );
    expect(result.reply).toBe("fresh");
    expect(result.timedOut).toBe(false);
    expect(closed).toBe(true);
    expect(cancelled).toBe(true);
  });

  // The bug this replaced: a fixed tail window drops old turns as new ones
  // arrive, so a count never grows and the wait hangs while Codex is answering.
  test("does not depend on the number of turns in the window", async () => {
    let call = 0;
    const result = await watchForReply(
      thread({ rolloutPath: "/tmp/r.jsonl" }),
      {
        watch: (_p, onChange) => {
          queueMicrotask(() => onChange());
          return { close: () => {} };
        },
        scan: async () => {
          call += 1;
          // Same count every time, but the second scan contains a new turn.
          return call === 1
            ? { messages: [], endOffset: 10 }
            : { messages: [msg("appended")], endOffset: 20 };
        },
        timer: () => ({ cancel: () => {} }),
      },
      1_000,
      0,
    );
    expect(result.reply).toBe("appended");
  });

  test("advances the offset so the same bytes are not re-read", async () => {
    const offsets: number[] = [];
    let fire: (() => void) | undefined;
    const pending = watchForReply(
      thread({ rolloutPath: "/tmp/r.jsonl" }),
      {
        watch: (_p, onChange) => {
          fire = onChange;
          return { close: () => {} };
        },
        scan: async (_p, from) => {
          offsets.push(from);
          return offsets.length < 3
            ? { messages: [], endOffset: from + 10 }
            : { messages: [msg("done")], endOffset: from + 10 };
        },
        timer: () => ({ cancel: () => {} }),
      },
      1_000,
      0,
    );
    await Promise.resolve();
    fire?.();
    await Promise.resolve();
    fire?.();
    await pending;
    expect(offsets).toEqual([0, 10, 20]);
  });

  test("reports a timeout when the deadline fires first", async () => {
    const result = await watchForReply(
      thread({ rolloutPath: "/tmp/r.jsonl" }),
      {
        watch: () => ({ close: () => {} }),
        scan: async (_p, from) => ({ messages: [], endOffset: from }),
        timer: (_ms, fireNow) => {
          queueMicrotask(fireNow);
          return { cancel: () => {} };
        },
      },
      1,
      0,
    );
    expect(result.timedOut).toBe(true);
  });

  test("times out immediately for a thread with no rollout", async () => {
    const result = await watchForReply(
      thread(),
      {
        watch: () => ({ close: () => {} }),
        scan: async (_p, from) => ({ messages: [], endOffset: from }),
        timer: () => ({ cancel: () => {} }),
      },
      1_000,
      0,
    );
    expect(result.timedOut).toBe(true);
  });
});

describe("resolveDelivery", () => {
  test("steers by default", () => {
    expect(resolveDelivery({ steer: false, queue: false })).toBe("steer");
  });

  test("takes the default from the environment", () => {
    expect(resolveDelivery({ steer: false, queue: false, env: "queue" })).toBe(
      "queue",
    );
  });

  test("lets a flag override the environment", () => {
    expect(resolveDelivery({ steer: false, queue: true, env: "steer" })).toBe(
      "queue",
    );
    expect(resolveDelivery({ steer: true, queue: false, env: "queue" })).toBe(
      "steer",
    );
  });

  test("refuses both flags at once", () => {
    expect(() => resolveDelivery({ steer: true, queue: true })).toThrow(
      /--steer or --queue/,
    );
  });

  test("names the allowed values when the environment holds another", () => {
    expect(() =>
      resolveDelivery({ steer: false, queue: false, env: "now" }),
    ).toThrow(/queue, steer/);
  });
});

describe("existingThreadUrl", () => {
  test("opens the existing thread with the message in its composer", () => {
    const url = new URL(existingThreadUrl("019fd8a9-4af5", "stop & look"));
    expect(url.protocol).toBe("codex:");
    expect(`${url.host}${url.pathname}`).toBe("threads/019fd8a9-4af5");
    expect(url.searchParams.get("prompt")).toBe("stop & look");
  });
});

describe("readComposerSettings", () => {
  test("reads the desktop follow-up and enter settings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-config-"));
    const path = join(dir, "config.toml");
    await writeFile(
      path,
      'model = "x"\n\n[desktop]\nfollowUpQueueMode = "queue"\ncomposerEnterBehavior = "cmdAlways"\n',
    );
    expect(readComposerSettings(path)).toEqual({
      followUpQueueMode: "queue",
      composerEnterBehavior: "cmdAlways",
    });
  });

  test("falls back to the desktop defaults", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codex-config-"));
    const path = join(dir, "config.toml");
    await writeFile(path, '[desktop]\nfollowUpQueueMode = "sideways"\n');
    const defaults = {
      followUpQueueMode: "steer",
      composerEnterBehavior: "enter",
    } as const;
    expect(readComposerSettings(path)).toEqual(defaults);
    expect(readComposerSettings(join(dir, "missing.toml"))).toEqual(defaults);
  });
});

describe("steerKeystroke", () => {
  test.each([
    ["steer", "enter", "keystroke return"],
    ["steer", "cmdAlways", "keystroke return using command down"],
    ["queue", "enter", "keystroke return using command down"],
    [
      "queue",
      "cmdIfMultiline",
      "keystroke return using {command down, shift down}",
    ],
  ] as const)("%s follow-ups with %s submit press %s", (mode, enter, key) => {
    expect(
      steerKeystroke({ followUpQueueMode: mode, composerEnterBehavior: enter }),
    ).toBe(key);
  });
});

describe("steerThread", () => {
  const steering = {
    followUpQueueMode: "steer",
    composerEnterBehavior: "enter",
  } as const;
  const desktop = (
    options: {
      rollout?: string;
      submitsOnPress?: number;
      failKeystroke?: string;
      composerRewrite?: (text: string) => string;
    } = {},
  ) => {
    const ran: string[][] = [];
    let prefilled = "";
    let presses = 0;
    return {
      ran,
      presses: () => presses,
      run: async (argv: string[]) => {
        ran.push(argv);
        if (argv[0] === "open") {
          prefilled =
            new URL(argv[argv.length - 1] ?? "").searchParams.get("prompt") ??
            "";
        }
        if (argv[0] === "osascript") {
          if (options.failKeystroke) throw new Error(options.failKeystroke);
          presses += 1;
          if (options.rollout && presses === options.submitsOnPress) {
            const landed = options.composerRewrite?.(prefilled) ?? prefilled;
            await writeFile(options.rollout, `${userLine(landed)}\n`, {
              flag: "a",
            });
          }
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    };
  };
  const submit = (over: Record<string, unknown> = {}) => {
    let clock = 0;
    return {
      composerMs: 1,
      confirmMs: 3_000,
      pollMs: 1_000,
      sleep: async () => {},
      now: () => (clock += 1_000),
      app: "/Applications/Codex.app",
      composer: steering,
      ...over,
    };
  };

  test("submits through the desktop app instead of the queue", async () => {
    const path = await rolloutWith(["earlier reply"]);
    const process = desktop({ rollout: path, submitsOnPress: 1 });
    const result = await steerThread(
      store([thread({ id: "t1", rolloutPath: path })]),
      process,
      { thread: "t1" },
      "look now",
      submit(),
    );
    expect(process.ran[0]).toEqual([
      "open",
      "-a",
      "/Applications/Codex.app",
      existingThreadUrl("t1", "look now"),
    ]);
    expect(process.ran[1]?.[0]).toBe("osascript");
    expect(process.ran[1]?.[2]).toContain(
      'tell process "Codex" to keystroke return',
    );
    expect(result).toEqual({
      threadId: "t1",
      label: "QA run",
      delivery: "steer",
      timedOut: false,
    });
  });

  test("presses submit only once when the first press is confirmed", async () => {
    const path = await rolloutWith([]);
    const process = desktop({ rollout: path, submitsOnPress: 1 });
    const result = await steerThread(
      store([thread({ id: "t1", rolloutPath: path })]),
      process,
      { thread: "t1" },
      "look now",
      submit(),
    );
    expect(process.presses()).toBe(1);
    expect(result.delivery).toBe("steer");
  });

  test("presses submit again when the first press left the message unsent", async () => {
    const path = await rolloutWith([]);
    const process = desktop({ rollout: path, submitsOnPress: 2 });
    const result = await steerThread(
      store([thread({ id: "t1", rolloutPath: path })]),
      process,
      { thread: "t1" },
      "look now",
      submit(),
    );
    expect(process.presses()).toBe(2);
    expect(result.delivery).toBe("steer");
  });

  test("fails as not confirmed, not steered, when no press reaches the rollout", async () => {
    const path = await rolloutWith([]);
    const process = desktop({ rollout: path });
    await expect(
      steerThread(
        store([thread({ id: "t1", rolloutPath: path })]),
        process,
        { thread: "t1" },
        "look now",
        submit(),
      ),
    ).rejects.toThrow(/steer not confirmed for thread t1/);
    expect(process.presses()).toBe(2);
  });

  test("confirms a steer whose URLs the composer rewrote as markdown links", async () => {
    const path = await rolloutWith([]);
    const linkify = (text: string) =>
      text.replace(/https:\/\/\S+/g, (url) => `[${url}](${url})`);
    const process = desktop({
      rollout: path,
      submitsOnPress: 1,
      composerRewrite: linkify,
    });
    const result = await steerThread(
      store([thread({ id: "t1", rolloutPath: path })]),
      process,
      { thread: "t1" },
      "Saw https://github.com/o/r/pull/576 merged (85dce81). Review CLEAN.",
      submit(),
    );
    expect(result.delivery).toBe("steer");
    expect(process.presses()).toBe(1);
  });

  test("an earlier user message with the same text does not confirm the steer", async () => {
    const path = await rolloutWith([]);
    await writeFile(path, `${userLine("look now")}\n`, { flag: "a" });
    await expect(
      steerThread(
        store([thread({ id: "t1", rolloutPath: path })]),
        desktop({ rollout: path }),
        { thread: "t1" },
        "look now",
        submit(),
      ),
    ).rejects.toThrow(/not confirmed/);
  });

  test("confirms a labeled message by its text in the rollout", async () => {
    const path = await rolloutWith([]);
    const result = await steerThread(
      store([thread({ id: "t1", rolloutPath: path })]),
      desktop({ rollout: path, submitsOnPress: 1 }),
      { thread: "t1" },
      `look now\n\n${"detail ".repeat(200)}`,
      submit(),
      undefined,
      "claude:abc",
    );
    expect(result.delivery).toBe("steer");
  });

  test("refuses to type when the thread has no rollout to confirm against", async () => {
    const process = desktop();
    await expect(
      steerThread(
        store([thread({ id: "t1" })]),
        process,
        { thread: "t1" },
        "look now",
        submit(),
      ),
    ).rejects.toThrow(/no rollout file/);
    expect(process.ran).toEqual([]);
  });

  test("presses the invert shortcut when follow-ups queue", async () => {
    const path = await rolloutWith([]);
    const process = desktop({ rollout: path, submitsOnPress: 1 });
    await steerThread(
      store([thread({ id: "t1", rolloutPath: path })]),
      process,
      { thread: "t1" },
      "look now",
      submit({
        composer: {
          followUpQueueMode: "queue",
          composerEnterBehavior: "enter",
        },
      }),
    );
    expect(process.ran[1]?.[2]).toContain(
      'tell process "Codex" to keystroke return using command down',
    );
  });

  test("says the message is still in the composer when focus moved", async () => {
    const path = await rolloutWith([]);
    await expect(
      steerThread(
        store([thread({ id: "t1", rolloutPath: path })]),
        desktop({ failKeystroke: "focus moved to Slack; nothing was typed" }),
        { thread: "t1" },
        "look now",
        submit(),
      ),
    ).rejects.toThrow(/left in the composer/);
  });

  test("needs the desktop app, which owns the running turn", async () => {
    await expect(
      steerThread(
        store([thread({ id: "t1" })]),
        desktop(),
        { thread: "t1" },
        "look now",
        submit({ app: null }),
      ),
    ).rejects.toThrow(/desktop app/);
  });

  test("waits for the next reply like a queued send", async () => {
    const path = await rolloutWith(["earlier reply"]);
    const result = await steerThread(
      store([thread({ id: "t1", rolloutPath: path })]),
      desktop({ rollout: path, submitsOnPress: 1 }),
      { thread: "t1" },
      "look now",
      submit(),
      {
        timeoutMs: 1_000,
        pollMs: 1,
        sleep: async () => {
          await writeFile(path, `${assistantLine("steered reply")}\n`, {
            flag: "a",
          });
        },
      },
    );
    expect(result.reply).toBe("steered reply");
    expect(result.timedOut).toBe(false);
  });
});
