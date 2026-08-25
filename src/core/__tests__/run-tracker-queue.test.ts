import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunState } from "../run-state.js";
import { createRunTracker } from "../run-tracker.js";

const runStateMocks = vi.hoisted(() => ({
  writeRunState: vi.fn(),
  pruneRuns: vi.fn(),
}));

vi.mock("../run-state.js", () => runStateMocks);

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeState(): RunState {
  return {
    runId: "1234abcd",
    sheetId: "sheet-id",
    status: "running",
    startedAt: new Date().toISOString(),
    dryRun: false,
    totalRows: 2,
    processedRows: 0,
    actionSummaries: [],
    errors: [],
    settings: { rateLimit: 0, retryAttempts: 0 },
  };
}

describe("run tracker checkpoint queue", () => {
  beforeEach(() => {
    runStateMocks.writeRunState.mockReset();
    runStateMocks.pruneRuns.mockReset().mockResolvedValue(0);
  });

  it("serializes checkpoint snapshots before the final state", async () => {
    const snapshots: RunState[] = [];
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const secondStarted = deferred<void>();
    const releaseSecond = deferred<void>();

    runStateMocks.writeRunState.mockImplementation(async (state: RunState) => {
      snapshots.push(structuredClone(state));
      if (snapshots.length === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      } else if (snapshots.length === 2) {
        secondStarted.resolve();
        await releaseSecond.promise;
      }
    });

    const state = makeState();
    const tracker = createRunTracker(state);
    tracker.onRowComplete(0, []);
    tracker.onRowComplete(1, []);
    const finalizing = tracker.finalize(false);

    await firstStarted.promise;
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.processedRows).toBe(1);

    releaseFirst.resolve();
    await secondStarted.promise;
    expect(snapshots).toHaveLength(2);
    expect(snapshots[1]!.processedRows).toBe(2);
    expect(snapshots[1]!.status).toBe("running");

    releaseSecond.resolve();
    await finalizing;

    expect(snapshots).toHaveLength(3);
    expect(snapshots[2]!.processedRows).toBe(2);
    expect(snapshots[2]!.status).toBe("completed");
    expect(runStateMocks.pruneRuns).toHaveBeenCalledWith(50);
  });

  it("keeps checkpoint failures best-effort", async () => {
    runStateMocks.writeRunState
      .mockRejectedValueOnce(new Error("checkpoint failed"))
      .mockResolvedValueOnce(undefined);

    const state = makeState();
    const tracker = createRunTracker(state);
    tracker.onRowComplete(0, []);

    await expect(tracker.finalize(false)).resolves.toBeUndefined();
    expect(runStateMocks.writeRunState).toHaveBeenCalledTimes(2);
    expect(state.status).toBe("completed");
  });

  it("sorts final run-state errors deterministically", async () => {
    runStateMocks.writeRunState.mockResolvedValue(undefined);
    const state = makeState();
    const tracker = createRunTracker(state);

    tracker.onError(1, "second", new Error("row one"));
    tracker.onError(0, "zeta", new Error("zeta failed"));
    tracker.onError(0, "alpha", new Error("alpha failed"));
    await tracker.finalize(false);

    expect(state.errors).toEqual([
      { rowIndex: 2, actionId: "alpha", error: "alpha failed" },
      { rowIndex: 2, actionId: "zeta", error: "zeta failed" },
      { rowIndex: 3, actionId: "second", error: "row one" },
    ]);
  });
});
