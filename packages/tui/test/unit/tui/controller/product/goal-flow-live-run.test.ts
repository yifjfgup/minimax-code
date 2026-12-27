import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GlobalThreadGoal } from "@mavis/shared/global-events";
import type { TuiGoalPort } from "../../../../../src/runtime/port.js";
import { isDeepStrictEqual } from "node:util";
import {
  ResourceReconciler,
  type ResourceSnapshot,
} from "../../../../../src/tui/controller/runtime/resource-reconciler.js";
import { TuiGoalBanner } from "../../../../../src/tui/features/goal/banner.js";
import {
  TUI_GOAL_LIVE_RUN_HINT_SUFFIX,
  TuiGoalFlow,
} from "../../../../../src/tui/controller/product/goal-flow.js";

// #425: `/goal clear` during a hung response used to report only "Goal cleared."
// while the response kept running, which read as the command doing nothing.
function createGoalFlow(hasLiveRun: boolean) {
  const goal = fixtureGoal({
    goalId: "goal-1",
    objective: "Count to one hundred",
  });
  const runtime = {
    isGoalEnabled: () => true,
    getGoal: vi.fn(async () => goal),
    clearGoal: vi.fn(async () => undefined),
    patchGoal: vi.fn(async (_sessionId: string, patch: { status?: string }) => ({
      ...goal,
      ...patch,
    })),
  };
  const setHint = vi.fn();
  const banner = new TuiGoalBanner({ animate: false });
  banner.setGoal(goal);
  vi.spyOn(banner, "setGoal");
  const flow = new TuiGoalFlow({
    resources: new ResourceReconciler(),
    runtime: runtime as never,
    currentSessionId: () => "session-a",
    banner: banner as never,
    composerDraft: { capture: vi.fn(() => ({})) } as never,
    editor: {} as never,
    surfaceHost: {} as never,
    append: vi.fn(),
    setHint,
    onChanged: vi.fn(),
    hasLiveRun: () => hasLiveRun,
  });
  return { flow, runtime, setHint, banner };
}

describe("TuiGoalFlow while a response is in flight", () => {
  it("clears the Goal and says the current response keeps running", async () => {
    const { flow, runtime, setHint, banner } = createGoalFlow(true);
    await expect(flow.execute("clear")).resolves.toBe("consumed");
    expect(runtime.clearGoal).toHaveBeenCalledWith("session-a");
    expect(banner.setGoal).toHaveBeenCalledWith(undefined);
    flow.dispose();
    expect(setHint).toHaveBeenCalledWith(`Goal cleared. ${TUI_GOAL_LIVE_RUN_HINT_SUFFIX}`);
  });

  it("pauses the Goal and says the current response keeps running", async () => {
    const { flow, runtime, setHint } = createGoalFlow(true);
    await expect(flow.execute("pause")).resolves.toBe("consumed");
    expect(runtime.patchGoal).toHaveBeenCalledWith("session-a", { status: "paused" });
    expect(setHint).toHaveBeenCalledWith(`Goal paused. ${TUI_GOAL_LIVE_RUN_HINT_SUFFIX}`);
    flow.dispose();
  });

  it("keeps the plain hints when idle", async () => {
    const { flow, setHint, runtime } = createGoalFlow(false);
    await flow.execute("clear");
    expect(setHint).toHaveBeenLastCalledWith("Goal cleared.");
    runtime.getGoal.mockResolvedValueOnce(fixtureGoal({ goalId: "replacement", status: "paused" }));
    await flow.execute("resume");
    expect(setHint).toHaveBeenLastCalledWith("Goal resumed.");
    flow.dispose();
  });
});

function fixtureGoal(overrides: Partial<GlobalThreadGoal> = {}): GlobalThreadGoal {
  return {
    sessionId: "session-a",
    goalId: "g1",
    objective: "Synthetic task",
    status: "active",
    createdAt: 2,
    updatedAt: 3,
    tokensUsed: 0,
    turnsUsed: 0,
    timeUsedSeconds: 0,
    tokenBudget: null,
    statusReason: null,
    hasKickoffAttachments: false,
    ...overrides,
  };
}

function setupGoalSync(resources = new ResourceReconciler()) {
  const state: { session?: string; goal?: GlobalThreadGoal; enabled: boolean } = {
    session: "session-a",
    goal: fixtureGoal(),
    enabled: true,
  };
  const runtime = {
    isGoalEnabled: () => state.enabled,
    getGoal: vi.fn<TuiGoalPort["getGoal"]>(async () => state.goal),
    patchGoal: vi.fn<TuiGoalPort["patchGoal"]>(async (sid, patch) => {
      if (state.goal?.sessionId !== sid) throw new Error("wrong Session");
      state.goal = { ...state.goal, ...patch, updatedAt: state.goal.updatedAt + 1 };
      return state.goal;
    }),
    clearGoal: vi.fn<TuiGoalPort["clearGoal"]>(async () => {
      state.goal = undefined;
      return true;
    }),
    createGoal: vi.fn<TuiGoalPort["createGoal"]>(async ({ sessionId, objective, attachments }) => {
      state.goal = fixtureGoal({
        sessionId,
        objective,
        hasKickoffAttachments: !!attachments?.length,
      });
      return state.goal;
    }),
  };
  const banner = new TuiGoalBanner({ animate: false });
  const setGoal = vi.spyOn(banner, "setGoal");
  const append = vi.fn();
  const onChanged = vi.fn();
  const setHint = vi.fn();
  const ensureSessionId = vi.fn(async (_onResolved: (id: string) => void) => state.session);
  const editor = { setText: vi.fn() };
  const surfaceHost = { setChatFocus: vi.fn() };
  const composerDraft = {
    capture: vi.fn(() => ({ attachments: [] as unknown[] })),
    reserveSubmission: vi.fn(),
    completeSubmission: vi.fn(async () => {}),
    restoreSubmission: vi.fn(),
    releaseReservedSubmission: vi.fn(async () => {}),
  };
  const flow = new TuiGoalFlow({
    resources,
    runtime,
    banner,
    currentSessionId: () => state.session,
    ensureSessionId,
    composerDraft: composerDraft as never,
    editor: editor as never,
    surfaceHost: surfaceHost as never,
    append,
    setHint,
    onChanged,
    hasLiveRun: () => true,
  });
  const update = (goal: GlobalThreadGoal) =>
    flow.project({
      type: "thread_goal.updated",
      source: "test",
      timestampMs: 10,
      sessionId: goal.sessionId,
      goal,
    });
  const clear = (goalId: string, sessionId = "session-a") =>
    flow.project({
      type: "thread_goal.cleared",
      source: "test",
      timestampMs: 10,
      sessionId,
      goalId,
    });
  return {
    state,
    runtime,
    banner,
    setGoal,
    flow,
    append,
    onChanged,
    setHint,
    ensureSessionId,
    editor,
    surfaceHost,
    composerDraft,
    update,
    clear,
  };
}

describe("Goal reconciliation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["pause", "clear"])(
    "does not consume %s without writing during a refresh",
    async (command) => {
      const { flow, runtime, state, setHint, update } = setupGoalSync();
      const pending = Promise.withResolvers<GlobalThreadGoal | undefined>();
      runtime.getGoal.mockReturnValueOnce(pending.promise);
      const result = flow.execute(command);
      expect(runtime.getGoal).toHaveBeenCalledWith("session-a");
      for (const reason of ["connected", "focus", "resume"]) flow.refresh("session-a", reason);
      await vi.advanceTimersByTimeAsync(2500);
      state.goal = fixtureGoal({ updatedAt: 4, tokensUsed: 50 });
      update(state.goal);
      expect(runtime.getGoal).toHaveBeenCalledTimes(1);
      pending.resolve(fixtureGoal());
      await expect(result).resolves.toBe("consumed");
      if (command === "pause") {
        expect(runtime.patchGoal).toHaveBeenCalledExactlyOnceWith("session-a", {
          status: "paused",
        });
      } else {
        expect(runtime.clearGoal).toHaveBeenCalledExactlyOnceWith("session-a");
      }
      expect(setHint).toHaveBeenCalledWith(expect.stringContaining(TUI_GOAL_LIVE_RUN_HINT_SUFFIX));
    },
  );

  it("distinguishes a failed read from a successful empty foreground read", async () => {
    const { flow, runtime, banner, append } = setupGoalSync();
    await flow.execute("pause");
    runtime.getGoal.mockRejectedValueOnce(new Error("busy"));
    void flow.refresh();
    await vi.advanceTimersByTimeAsync(400);
    expect(banner.getGoal()?.status).toBe("paused");
    runtime.getGoal.mockResolvedValue(undefined);
    await flow.execute("");
    expect(banner.getGoal()).toBeUndefined();
    expect(append).toHaveBeenCalledExactlyOnceWith(
      "No Goal exists for the active Session.",
      "warning",
    );
  });

  it("does not let a retired update or completion replace the new Goal", async () => {
    const { flow, update, clear, state, append, banner } = setupGoalSync();
    const previous = fixtureGoal();
    update(previous);
    state.goal = fixtureGoal({ goalId: "g2", objective: "Replacement", updatedAt: 1 });
    void flow.refresh();
    await vi.advanceTimersByTimeAsync(400);
    expect(banner.getGoal()).toEqual(state.goal);
    clear("g1");
    update(previous);
    expect(banner.getGoal()).toEqual(state.goal);
    update({ ...previous, status: "complete" });
    expect(banner.getGoal()).toEqual(state.goal);
    expect(append).not.toHaveBeenCalled();
  });
});

const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

describe("Goal commands and lifecycle", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["value", "absence", "error"])(
    "keeps a foreground write ahead of a late %s",
    async (kind) => {
      const { flow, runtime, banner, setHint, append } = setupGoalSync();
      const slow = Promise.withResolvers<GlobalThreadGoal | undefined>();
      runtime.getGoal.mockReturnValueOnce(slow.promise);
      flow.refresh();
      await advance();
      await expect(flow.execute("pause")).resolves.toBe("consumed");
      expect(runtime.getGoal).toHaveBeenCalledTimes(2);
      expect(banner.getGoal()?.status).toBe("paused");
      if (kind === "error") slow.reject(new Error("offline"));
      else slow.resolve(kind === "value" ? fixtureGoal() : undefined);
      await advance(1);
      expect(banner.getGoal()?.status).toBe("paused");
      expect(runtime.patchGoal).toHaveBeenCalledExactlyOnceWith("session-a", { status: "paused" });
      expect(runtime.getGoal).toHaveBeenCalledTimes(3);
      expect(setHint).toHaveBeenCalledOnce();
      expect(append).not.toHaveBeenCalled();
    },
  );

  it("binds a pending create before activation and preserves its attachment reservation", async () => {
    const { state, flow, runtime, composerDraft, ensureSessionId, banner } = setupGoalSync();
    state.session = undefined;
    state.goal = undefined;
    const attachment = { type: "file", fileName: "sample.txt", filePath: "/workspace/sample.txt" };
    const captured = { attachments: [attachment] };
    composerDraft.capture.mockReturnValue(captured);
    const creation = Promise.withResolvers<string>();
    ensureSessionId.mockImplementationOnce((onResolved) => {
      onResolved("session-a");
      state.session = "session-a";
      flow.refresh();
      return creation.promise;
    });
    const result = flow.execute("New objective budget=5K");
    flow.refresh(undefined, "focus");
    await advance(3_000);
    expect(runtime.getGoal).not.toHaveBeenCalled();
    creation.resolve("session-a");
    await expect(result).resolves.toBe("consumed");
    expect(runtime.createGoal).toHaveBeenCalledExactlyOnceWith({
      sessionId: "session-a",
      objective: "New objective",
      tokenBudget: 5000,
      attachments: [attachment],
    });
    expect(composerDraft.reserveSubmission).toHaveBeenCalledExactlyOnceWith(captured);
    expect(composerDraft.completeSubmission).toHaveBeenCalledExactlyOnceWith(captured);
    expect(banner.getGoal()?.hasKickoffAttachments).toBe(true);
    await advance(1);
    expect(runtime.getGoal).toHaveBeenCalledTimes(2);
  });

  it("never redirects an unresolved create to another Session", async () => {
    const { state, flow, runtime, ensureSessionId, composerDraft } = setupGoalSync();
    state.session = undefined;
    const creation = Promise.withResolvers<string>();
    ensureSessionId.mockReturnValueOnce(creation.promise);
    const result = flow.execute("First objective");
    state.session = "session-b";
    state.goal = undefined;
    flow.refresh();
    creation.resolve("session-a");
    await result;
    await advance();
    expect(runtime.createGoal).not.toHaveBeenCalled();
    expect(runtime.patchGoal).not.toHaveBeenCalled();
    expect(composerDraft.reserveSubmission).not.toHaveBeenCalled();
    expect(runtime.getGoal).toHaveBeenCalledExactlyOnceWith("session-b");
  });

  it.each(["success", "failure"])(
    "releases an old create on %s without touching the next draft",
    async (outcome) => {
      const { flow, runtime, state, composerDraft, setHint, append, banner } = setupGoalSync();
      const captured = { attachments: [{ type: "file", filePath: "/workspace/data" }] };
      composerDraft.capture.mockReturnValue(captured);
      const pending = Promise.withResolvers<GlobalThreadGoal>();
      runtime.createGoal.mockReturnValueOnce(pending.promise);
      state.goal = undefined;
      const submitting = flow.execute("Initial");
      await advance();
      expect(composerDraft.reserveSubmission).toHaveBeenCalledOnce();
      state.session = "session-b";
      state.goal = fixtureGoal({ sessionId: state.session, goalId: "b" });
      flow.refresh();
      await advance();
      if (outcome === "success") pending.resolve(fixtureGoal());
      else pending.reject(new Error("busy"));
      await expect(submitting).resolves.toBe("consumed");
      expect(composerDraft.releaseReservedSubmission).toHaveBeenCalledExactlyOnceWith(captured);
      expect(composerDraft.completeSubmission).not.toHaveBeenCalled();
      expect(composerDraft.restoreSubmission).not.toHaveBeenCalled();
      expect(banner.getGoal()?.goalId).toBe("b");
      expect(setHint).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
    },
  );

  it("drops late Session creation failures after navigation and all commands after disposal", async () => {
    const { state, flow, runtime, ensureSessionId, append } = setupGoalSync();
    state.session = undefined;
    const delayed = Promise.withResolvers<string>();
    ensureSessionId.mockReturnValueOnce(delayed.promise);
    const submitting = flow.execute("Initial");
    state.session = "session-b";
    flow.refresh();
    delayed.reject(new Error("conflict"));
    await expect(submitting).resolves.toBe("consumed");
    flow.dispose();
    state.session = undefined;
    await flow.execute("Late");
    expect(ensureSessionId).toHaveBeenCalledOnce();
    expect(append).not.toHaveBeenCalled();
    expect(runtime.getGoal).not.toHaveBeenCalled();
    expect(runtime.createGoal).not.toHaveBeenCalled();
  });

  it("rejects a stale first command read when a clear arrived before hydration", async () => {
    const { flow, state, runtime, banner, clear, append } = setupGoalSync();
    const pending = Promise.withResolvers<GlobalThreadGoal>();
    runtime.getGoal.mockReturnValueOnce(pending.promise);
    const pausing = flow.execute("pause");
    clear("g1");
    state.goal = fixtureGoal({ goalId: "other" });
    pending.resolve(fixtureGoal());
    await expect(pausing).resolves.toBe("retained");
    expect(runtime.patchGoal).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledWith(expect.stringContaining("Goal changed"), "warning");
    await advance();
    expect(banner.getGoal()).toEqual(state.goal);
  });

  it("restores a failed create once, releases its lease and never retries the write", async () => {
    const { state, flow, runtime, composerDraft, append, banner } = setupGoalSync();
    state.goal = undefined;
    const captured = { attachments: [{ type: "file", filePath: "/workspace/data" }] };
    composerDraft.capture.mockReturnValue(captured);
    runtime.createGoal.mockRejectedValueOnce(new Error("busy"));
    await expect(flow.execute("Attempt")).resolves.toBe("retained");
    expect(composerDraft.restoreSubmission).toHaveBeenCalledExactlyOnceWith(captured);
    expect(composerDraft.completeSubmission).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledWith(expect.stringContaining("draft is preserved"), "error");
    state.goal = fixtureGoal({ goalId: "replacement" });
    await advance(3_000);
    expect(banner.getGoal()?.goalId).toBe("replacement");
    expect(runtime.createGoal).toHaveBeenCalledTimes(1);
  });

  it("edits only on submission, respects immutable attachments and releases on early returns", async () => {
    const { flow, runtime, composerDraft, editor, surfaceHost, banner, state } = setupGoalSync();
    await flow.execute("edit");
    expect(editor.setText).toHaveBeenCalledExactlyOnceWith("/goal Synthetic task");
    expect(surfaceHost.setChatFocus).toHaveBeenCalledExactlyOnceWith(editor);
    expect(runtime.patchGoal).not.toHaveBeenCalled();
    composerDraft.capture.mockReturnValueOnce({ attachments: [{}] });
    await expect(flow.execute("Modified")).resolves.toBe("retained");
    expect(runtime.patchGoal).not.toHaveBeenCalled();
    await flow.execute("Modified budget=4K");
    await flow.execute("budget=clear");
    await flow.execute("resume");
    expect(runtime.patchGoal.mock.calls).toEqual([
      ["session-a", { objective: "Modified", tokenBudget: 4000 }],
      ["session-a", { tokenBudget: null }],
      ["session-a", { status: "active" }],
    ]);
    state.goal = undefined;
    await advance(2_100);
    expect(banner.getGoal()).toBeUndefined();
    expect(editor.setText).toHaveBeenCalledTimes(1);
    expect(surfaceHost.setChatFocus).toHaveBeenCalledTimes(1);
    expect(runtime.createGoal).not.toHaveBeenCalled();
  });

  it.each(["edit", "budget=clear", "clear", "resume", "pause"])(
    "applies a confirmed empty result for %s",
    async (command) => {
      const { flow, state, runtime, append, banner } = setupGoalSync();
      await flow.execute("");
      expect(banner.getGoal()?.goalId).toBe("g1");
      state.goal = undefined;
      await flow.execute(command);
      expect(append).toHaveBeenLastCalledWith("No Goal exists for the active Session.", "warning");
      expect(banner.getGoal()).toBeUndefined();
      expect(runtime.patchGoal).not.toHaveBeenCalled();
      expect(runtime.clearGoal).not.toHaveBeenCalled();
    },
  );

  it("keeps blocked recovery ahead of reads and reports a failed patch just once", async () => {
    const { state, flow, runtime, banner, setHint, append } = setupGoalSync();
    state.goal = fixtureGoal({ status: "blocked" });
    flow.refresh();
    await advance();
    const write = Promise.withResolvers<GlobalThreadGoal>();
    runtime.patchGoal.mockReturnValueOnce(write.promise);
    const resume = flow.resumeBlocked();
    flow.refresh(undefined, "focus");
    await advance(3_000);
    expect(runtime.getGoal).toHaveBeenCalledTimes(1);
    state.goal = fixtureGoal({ status: "active", updatedAt: 4 });
    write.resolve(state.goal);
    await expect(resume).resolves.toBe("resumed");
    expect(runtime.patchGoal).toHaveBeenCalledExactlyOnceWith("session-a", { status: "active" });
    await advance();
    expect(setHint).toHaveBeenCalledExactlyOnceWith("Goal resumed.");
    expect(banner.getGoal()?.status).toBe("active");
    state.goal = fixtureGoal({ status: "blocked", updatedAt: 5 });
    await advance(2_000);
    runtime.patchGoal.mockRejectedValueOnce(new Error("offline"));
    await expect(flow.resumeBlocked()).resolves.toBe("failed");
    await advance(10_000);
    expect(append).toHaveBeenCalledOnce();
    expect(runtime.patchGoal).toHaveBeenCalledTimes(2);
    expect(banner.getGoal()?.status).toBe("blocked");
  });

  it("fences reads and commands across A, B, A and disposal", async () => {
    const { flow, state, banner, runtime, setGoal, append } = setupGoalSync();
    const slow = Promise.withResolvers<GlobalThreadGoal>();
    const foreground = Promise.withResolvers<GlobalThreadGoal>();
    runtime.getGoal.mockReturnValueOnce(slow.promise).mockReturnValueOnce(foreground.promise);
    flow.refresh();
    await advance();
    const clearing = flow.execute("clear");
    state.session = "session-b";
    state.goal = fixtureGoal({ sessionId: "session-b", goalId: "b" });
    flow.refresh();
    expect(banner.getGoal()).toBeUndefined();
    await advance();
    expect(banner.getGoal()?.goalId).toBe("b");
    state.session = "session-a";
    state.goal = fixtureGoal({ goalId: "a2" });
    flow.refresh();
    expect(banner.getGoal()).toBeUndefined();
    await advance();
    slow.resolve(fixtureGoal());
    foreground.resolve(fixtureGoal());
    await clearing;
    await advance(10);
    expect(banner.getGoal()?.goalId).toBe("a2");
    expect(runtime.clearGoal).not.toHaveBeenCalled();
    const stop = Promise.withResolvers<undefined>();
    runtime.getGoal.mockReturnValueOnce(stop.promise);
    await advance(2_000);
    const projections = setGoal.mock.calls.length;
    flow.dispose();
    stop.resolve(undefined);
    await advance(30_000);
    expect(setGoal).toHaveBeenCalledTimes(projections);
    expect(append).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Goal projection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("recovers a first failed read and stops after confirmed absence until a new trigger", async () => {
    const { state, flow, runtime, banner, setGoal, onChanged } = setupGoalSync();
    runtime.getGoal.mockRejectedValueOnce(new Error("offline"));
    flow.refresh();
    await advance(999);
    expect(setGoal).not.toHaveBeenCalled();
    await advance(1);
    expect(banner.getGoal()?.goalId).toBe("g1");
    state.goal = undefined;
    await advance(2_000);
    expect(banner.getGoal()).toBeUndefined();
    state.goal = fixtureGoal({ goalId: "new" });
    await advance(30_000);
    expect(runtime.getGoal).toHaveBeenCalledTimes(3);
    expect(onChanged).toHaveBeenCalledTimes(2);
    flow.refresh(undefined, "focus");
    await advance();
    expect(banner.getGoal()?.goalId).toBe("new");
  });

  it.each(["paused", "blocked", "budget_limited", "usage_limited", "active"] as const)(
    "keeps checking a visible %s Goal even without animation or focus",
    async (status) => {
      const { state, flow, runtime, banner, setGoal, onChanged, append } = setupGoalSync();
      state.goal = fixtureGoal({
        status,
        executionWait: status === "active" ? { reason: "required_background", sinceMs: 9 } : null,
      });
      flow.refresh();
      await advance();
      if (status === "active") expect(banner.render(130).join(" ")).toContain("Waiting for");
      await advance(30_000);
      expect(runtime.getGoal).toHaveBeenCalledTimes(16);
      expect(setGoal).toHaveBeenCalledOnce();
      expect(onChanged).toHaveBeenCalledOnce();
      state.goal = undefined;
      await advance(2_000);
      expect(banner.getGoal()).toBeUndefined();
      expect(setGoal).toHaveBeenCalledTimes(2);
      expect(onChanged).toHaveBeenCalledTimes(2);
      expect(append).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("does not poll without a Session or when disabled, or re-project local clock ticks", async () => {
    const { flow, state, runtime, banner, setGoal, onChanged } = setupGoalSync();
    state.session = undefined;
    flow.refresh();
    await advance(30_000);
    state.session = "session-a";
    state.enabled = false;
    flow.refresh();
    await advance(30_000);
    expect(runtime.getGoal).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    state.enabled = true;
    const start = Date.now();
    runtime.getGoal.mockImplementation(async () =>
      fixtureGoal({
        timeUsedSeconds: Math.floor((Date.now() - start) / 1000),
        updatedAt: Date.now(),
      }),
    );
    flow.refresh();
    await advance(30_000);
    expect(runtime.getGoal).toHaveBeenCalledTimes(16);
    expect(setGoal).toHaveBeenCalledOnce();
    expect(onChanged).toHaveBeenCalledOnce();
    expect(banner.render(120).join(" ")).toContain("30s active");
    runtime.getGoal.mockResolvedValue(fixtureGoal({ timeUsedSeconds: 46, updatedAt: Date.now() }));
    await advance(2_000);
    expect(banner.render(120).join(" ")).toContain("46s active");
    runtime.getGoal.mockResolvedValue(fixtureGoal({ timeUsedSeconds: 10, updatedAt: Date.now() }));
    await advance(2_000);
    expect(banner.render(120).join(" ")).toContain("48s active");
    expect(setGoal).toHaveBeenCalledTimes(2);
    flow.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps elapsed time monotonic across a pause, resume and fractional tick updates", async () => {
    const { flow, state, banner, update, setGoal } = setupGoalSync();
    state.goal = fixtureGoal({ timeUsedSeconds: 12 });
    flow.refresh();
    await advance(1_900);
    state.goal = { ...state.goal, tokensUsed: 1, updatedAt: 4 };
    update(state.goal);
    await advance(200);
    expect(banner.render(120)[0]).toContain("14s active");
    state.goal = { ...state.goal, status: "paused", updatedAt: 5 };
    update(state.goal);
    await advance(4_100);
    expect(banner.render(120)[0]).toContain("14s active");
    state.goal = { ...state.goal, status: "active", updatedAt: 6 };
    update(state.goal);
    await advance(1_100);
    expect(banner.render(120)[0]).toContain("15s active");
    expect(setGoal).toHaveBeenCalledTimes(4);
    state.goal = fixtureGoal({ goalId: "fresh" });
    await advance(950);
    expect(banner.render(120)[0]).toContain("0s active");
  });

  it("tracks same-ID progress even when a wait does not advance the decision epoch", async () => {
    const { state, flow, banner, update, setGoal } = setupGoalSync();
    flow.refresh();
    await advance();
    state.goal = fixtureGoal({ executionWait: { reason: "required_background", sinceMs: 10 } });
    update(state.goal);
    await advance(300);
    expect(banner.getGoal()?.executionWait?.reason).toBe("required_background");
    const changes: Partial<GlobalThreadGoal>[] = [
      { executionWait: null },
      { tokensUsed: 501 },
      { turnsUsed: 6 },
      { tokenBudget: 8_000 },
      { hasKickoffAttachments: true },
      { objective: "Revised" },
      {
        lastVerification: {
          backend: "evaluator",
          verdict: "not_met",
          missing: ["proof"],
          reason: "Review",
          notMetStreak: 1,
          at: 4,
        },
      },
      { status: "blocked" },
    ];
    for (const change of changes) {
      state.goal = { ...state.goal, ...change };
      await advance(2_000);
      expect(banner.getGoal()).toEqual(state.goal);
    }
    expect(setGoal).toHaveBeenCalledTimes(changes.length + 2);
  });

  it("projects only ordered local facts and confirms ambiguous identities before showing them", async () => {
    const { state, runtime, flow, banner, clear, update, append, setGoal } = setupGoalSync();
    const current = fixtureGoal({ updatedAt: 20 });
    update(current);
    update({ ...current, status: "paused", updatedAt: 21 });
    update(current);
    update({ ...current, sessionId: "session-b", updatedAt: 22 });
    clear("g1", "session-b");
    expect(banner.getGoal()?.status).toBe("paused");
    expect(setGoal).toHaveBeenCalledTimes(2);
    const next = fixtureGoal({ goalId: "g2", updatedAt: 1 });
    state.goal = next;
    for (let i = 0; i < 100; i++) update(next);
    expect(setGoal).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(banner.getGoal()).toEqual(next);
    expect(runtime.getGoal).toHaveBeenCalledOnce();
    state.goal = undefined;
    clear("g2");
    clear("g2");
    update(next);
    update({ ...next, status: "complete", updatedAt: 2 });
    expect(setGoal).toHaveBeenCalledTimes(4);
    expect(banner.getGoal()).toBeUndefined();
    expect(append).not.toHaveBeenCalled();
    await advance(30_000);
    expect(runtime.getGoal).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    update(fixtureGoal({ goalId: "g3" }));
    expect(banner.getGoal()?.goalId).toBe("g3");
  });

  it("confirms conflicting completion events and ignores events while disabled", async () => {
    const { flow, state, update, runtime, banner, append } = setupGoalSync();
    state.enabled = false;
    update(fixtureGoal());
    await advance(5_000);
    expect(banner.getGoal()).toBeUndefined();
    expect(runtime.getGoal).not.toHaveBeenCalled();
    state.enabled = true;
    flow.refresh();
    await advance();
    const ambiguous = fixtureGoal({ status: "complete" });
    update(ambiguous);
    await advance(300);
    expect(banner.getGoal()?.status).toBe("active");
    expect(append).not.toHaveBeenCalled();
    state.goal = fixtureGoal({ goalId: "other", status: "complete", updatedAt: 1 });
    update(state.goal);
    expect(banner.getGoal()?.status).toBe("active");
    await advance(300);
    expect(banner.getGoal()).toBeUndefined();
    update(state.goal);
    expect(append).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Goal complete"));
  });

  it("hides completed snapshots silently, announces only the real completion once", async () => {
    const { flow, state, banner, update, append } = setupGoalSync();
    flow.refresh();
    await advance();
    state.goal = fixtureGoal({ status: "complete", updatedAt: 4 });
    await advance(2_000);
    expect(banner.getGoal()).toBeUndefined();
    expect(append).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    update(state.goal);
    update(state.goal);
    expect(append).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Goal complete"));
    expect(banner.getGoal()).toBeUndefined();
  });

  it("keeps a cleared ID and an older decision out of later snapshots", async () => {
    const { runtime, state, flow, update, clear, banner, setGoal } = setupGoalSync();
    const paused = fixtureGoal({ goalId: "other", status: "paused", updatedAt: 8 });
    update(paused);
    state.goal = paused;
    runtime.getGoal
      .mockResolvedValueOnce(fixtureGoal())
      .mockResolvedValueOnce({ ...paused, status: "active", updatedAt: 7 });
    clear("g1");
    await advance();
    expect(banner.getGoal()).toEqual(paused);
    await advance(1_000);
    expect(banner.getGoal()).toEqual(paused);
    await advance(2_000);
    expect(runtime.getGoal).toHaveBeenCalledTimes(3);
    expect(setGoal).toHaveBeenCalledOnce();
  });

  it("checks once for a replacement when a matching clear races an in-flight read", async () => {
    const { runtime, state, flow, clear, banner, setGoal } = setupGoalSync();
    flow.refresh();
    await advance();
    const delayed = Promise.withResolvers<GlobalThreadGoal>();
    runtime.getGoal.mockReturnValueOnce(delayed.promise);
    await advance(2_000);
    state.goal = fixtureGoal({ goalId: "replacement", updatedAt: 1 });
    clear("g1");
    clear("g1");
    expect(banner.getGoal()).toBeUndefined();
    delayed.resolve(fixtureGoal());
    await advance(300);
    expect(banner.getGoal()).toEqual(state.goal);
    expect(runtime.getGoal).toHaveBeenCalledTimes(3);
    expect(setGoal).toHaveBeenCalledTimes(3);
  });

  it("does not let a delayed empty read erase a fresh event", async () => {
    const { runtime, flow, update, banner } = setupGoalSync();
    const pending = Promise.withResolvers<undefined>();
    runtime.getGoal.mockReturnValueOnce(pending.promise);
    flow.refresh();
    await advance();
    update(fixtureGoal({ goalId: "new" }));
    pending.resolve(undefined);
    await advance(500);
    expect(banner.getGoal()?.goalId).toBe("new");
  });
});

type Question = {
  ownerSessionId: string;
  requestId: string;
  runId: string;
  toolCallId: string;
  agent: string;
  running: boolean;
};

function question(ownerSessionId: string, requestId: string): Question {
  return {
    ownerSessionId,
    requestId,
    agent: "worker",
    running: true,
    runId: `run-${ownerSessionId}`,
    toolCallId: `call-${requestId}`,
  };
}

// Only a test consumer. A partial list may add known requests but cannot withdraw omitted ones.
function watchQuestions(resources: ResourceReconciler, root: string) {
  const source = { rows: [] as Question[] };
  const read = vi.fn(async (): Promise<ResourceSnapshot<Question[]>> => ({
    kind: "present",
    value: source.rows,
  }));
  const redraw = vi.fn();
  const shown = new Map<string, { request: Question; draft: string }>();
  const subscription = resources.watch<Question[]>({
    key: `pendingRequests:${root}`,
    read,
    nextCheckMs: () => 1_000,
    apply(result) {
      const next =
        result.kind === "partial"
          ? new Map(shown)
          : new Map<string, { request: Question; draft: string }>();
      if (result.kind !== "absent") {
        for (const request of result.value) {
          const key = `${request.ownerSessionId}/${request.requestId}`;
          next.set(key, { request, draft: shown.get(key)?.draft ?? "" });
        }
      }
      if (isDeepStrictEqual(shown, next)) return;
      shown.clear();
      for (const [key, item] of next) shown.set(key, item);
      redraw();
    },
  });
  subscription.request("activation");
  return { read, source, shown, redraw, subscription };
}

describe("one reconciler for the real Goal adapter and a synthetic pending collection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("discovers the first request, a second from the same running owner, and independent Workers", async () => {
    const owner = new ResourceReconciler();
    const { flow, runtime, state, banner, append } = setupGoalSync(owner);
    state.goal = undefined;
    flow.refresh();
    const r1 = watchQuestions(owner, "r1");
    const { source, shown, read, redraw } = r1;
    const q1 = question("w1", "q1");
    const q2 = question("w1", "q2");
    await advance();
    expect(shown.size).toBe(0);
    source.rows = [q1];
    await advance(1_000);
    const first = shown.get("w1/q1")!;
    expect(first.request).toEqual(q1);
    first.draft = "unfinished";
    source.rows = [q1, q2];
    await advance(1_000);
    expect([...shown.keys()]).toEqual(["w1/q1", "w1/q2"]);
    expect(runtime.getGoal).toHaveBeenCalledTimes(1);
    read
      .mockResolvedValueOnce({ kind: "partial", value: [q2] })
      .mockRejectedValueOnce(new Error("locked"));
    await advance(2_000);
    expect(shown.get("w1/q1")).toEqual({ request: q1, draft: "unfinished" });
    expect(shown.get("w1/q2")?.request).toEqual(q2);
    expect(redraw).toHaveBeenCalledTimes(2);
    state.goal = fixtureGoal();
    flow.refresh(undefined, "focus");
    await advance();
    expect(banner.getGoal()?.goalId).toBe("g1");
    source.rows = [q1];
    state.goal = undefined;
    await advance(2_000);
    expect(banner.getGoal()).toBeUndefined();
    expect([...shown.keys()]).toEqual(["w1/q1"]);
    expect(shown.get("w1/q1")?.draft).toBe("unfinished");
    source.rows = [];
    await advance(1_000);
    expect(shown.size).toBe(0);
    source.rows = [question("w2", "same"), question("w3", "same")];
    await advance(1_000);
    expect([...shown.keys()]).toEqual(["w2/same", "w3/same"]);
    expect(shown.get("w2/same")?.draft).toBe("");
    const r2 = watchQuestions(owner, "r2");
    const reads = read.mock.calls.length;
    const redraws = redraw.mock.calls.length;
    for (let i = 0; i < 100; i++) {
      r2.source.rows = [question("outside", String(i))];
      r2.subscription.request("targeted");
    }
    await advance(500);
    expect(read).toHaveBeenCalledTimes(reads);
    expect(r2.read).toHaveBeenCalledTimes(1);
    expect([...r2.shown.keys()]).toEqual(["outside/99"]);
    for (let i = 0; i < 100; i++) r1.subscription.request("coarse");
    await advance(300);
    expect(read).toHaveBeenCalledTimes(reads + 1);
    expect(redraw).toHaveBeenCalledTimes(redraws);
    expect(runtime.getGoal).toHaveBeenCalledTimes(3);
    expect(append).not.toHaveBeenCalled();
    const late = Promise.withResolvers<ResourceSnapshot<Question[]>>();
    read.mockReturnValueOnce(late.promise);
    r1.subscription.request("before switch");
    await advance(300);
    r1.subscription.dispose();
    late.resolve({ kind: "present", value: [] });
    await advance(1_000);
    expect(redraw).toHaveBeenCalledTimes(redraws);
    expect([...r2.shown.keys()]).toEqual(["outside/99"]);
    owner.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["slow", "error"])(
    "a %s port cannot block the other resource in either direction",
    async (mode) => {
      const owner = new ResourceReconciler();
      const { flow, runtime, banner, state } = setupGoalSync(owner);
      const questions = watchQuestions(owner, "root");
      const pendingGoal = Promise.withResolvers<GlobalThreadGoal>();
      const pendingList = Promise.withResolvers<ResourceSnapshot<Question[]>>();
      if (mode === "slow") runtime.getGoal.mockReturnValueOnce(pendingGoal.promise);
      else runtime.getGoal.mockRejectedValueOnce(new Error("busy"));
      flow.refresh();
      await advance();
      questions.source.rows = [question("w1", "q1")];
      await advance(1_000);
      expect(questions.shown.size).toBe(1);
      pendingGoal.resolve(fixtureGoal());
      await advance(1);
      expect(banner.getGoal()).toBeDefined();
      if (mode === "slow") questions.read.mockReturnValueOnce(pendingList.promise);
      else questions.read.mockRejectedValueOnce(new Error("busy"));
      state.goal = undefined;
      await advance(2_000);
      expect(banner.getGoal()).toBeUndefined();
      expect(questions.shown.size).toBe(1);
      owner.dispose();
      pendingList.resolve({ kind: "present", value: [] });
      await advance(1);
      expect(questions.shown.size).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["none", "unchanged", "unrelated"])(
    "converges independently with %s hints for 30s",
    async (mode) => {
      const owner = new ResourceReconciler();
      const { flow, runtime, setGoal, banner, state } = setupGoalSync(owner);
      const r1 = watchQuestions(owner, "r1");
      const r2 = watchQuestions(owner, "r2");
      r2.source.rows = [question("other", "one")];
      flow.refresh();
      await advance();
      for (let second = 1; second <= 30; second++) {
        if (second === 4) state.goal = undefined;
        if (second === 6) r1.source.rows = [question("w1", "q1")];
        if (mode === "unrelated") {
          for (let i = 0; i < 50; i++) r2.subscription.request("targeted");
        } else if (mode === "unchanged") {
          r2.subscription.request("unchanged");
        }
        await advance(1_000);
        if (second >= 4) expect(banner.getGoal()).toBeUndefined();
      }
      expect(runtime.getGoal).toHaveBeenCalledTimes(3);
      expect(setGoal).toHaveBeenCalledTimes(2);
      expect(r1.read).toHaveBeenCalledTimes(31);
      expect(r1.redraw).toHaveBeenCalledOnce();
      expect(r2.redraw).toHaveBeenCalledOnce();
      owner.dispose();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
