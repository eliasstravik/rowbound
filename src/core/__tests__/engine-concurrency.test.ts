import { beforeEach, describe, expect, it, vi } from "vitest";
import { runPipeline } from "../engine.js";
import { executeExecAction } from "../exec.js";
import type {
  Adapter,
  CellUpdate,
  PipelineConfig,
  Row,
  SheetRef,
} from "../types.js";

vi.mock("../exec.js", () => ({
  executeExecAction: vi.fn(),
}));

const mockExecuteExecAction = vi.mocked(executeExecAction);
const REF: SheetRef = { spreadsheetId: "sheet-id", sheetName: "Source" };

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class TestAdapter implements Adapter {
  readonly writes: CellUpdate[] = [];
  writeCellImpl?: (update: CellUpdate) => Promise<void>;

  constructor(private readonly rows: Row[]) {}

  async readRows(): Promise<Row[]> {
    return this.rows;
  }

  async writeCell(_ref: SheetRef, update: CellUpdate): Promise<void> {
    this.writes.push(update);
    await this.writeCellImpl?.(update);
  }

  async writeBatch(): Promise<void> {}

  async readConfig(): Promise<PipelineConfig | null> {
    return null;
  }

  async writeConfig(): Promise<void> {}

  async getHeaders(): Promise<string[]> {
    return this.rows.length > 0 ? Object.keys(this.rows[0]!) : [];
  }
}

function makeConfig(
  concurrency: number,
  actions: PipelineConfig["actions"] = [
    {
      id: "work",
      type: "exec",
      target: "result",
      command: "work",
    },
  ],
): PipelineConfig {
  return {
    version: "1",
    actions,
    settings: {
      concurrency,
      rateLimit: 0,
      retryAttempts: 0,
      retryBackoff: "exponential",
    },
  };
}

function rows(count: number): Row[] {
  return Array.from({ length: count }, (_, index) => ({
    id: String(index),
    result: "",
  }));
}

describe("runPipeline row concurrency", () => {
  beforeEach(() => {
    mockExecuteExecAction.mockReset();
  });

  it("bounds active rows while allowing overlap", async () => {
    const gates: Array<Deferred<string | null>> = [];
    const twoStarted = deferred<void>();
    const threeStarted = deferred<void>();
    let active = 0;
    let maxActive = 0;

    mockExecuteExecAction.mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      const gate = deferred<string | null>();
      gates.push(gate);
      if (gates.length === 2) twoStarted.resolve();
      if (gates.length === 3) threeStarted.resolve();
      try {
        return await gate.promise;
      } finally {
        active--;
      }
    });

    const run = runPipeline({
      adapter: new TestAdapter(rows(3)),
      ref: REF,
      config: makeConfig(2),
      env: {},
    });

    await twoStarted.promise;
    expect(active).toBe(2);
    expect(gates).toHaveLength(2);

    gates[0]!.resolve("done-0");
    await threeStarted.promise;
    expect(maxActive).toBe(2);

    gates[1]!.resolve("done-1");
    gates[2]!.resolve("done-2");
    const result = await run;

    expect(result.processedRows).toBe(3);
    expect(maxActive).toBe(2);
  });

  it("processes rows sequentially when concurrency is one", async () => {
    const gates: Array<Deferred<string | null>> = [];
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    let active = 0;
    let maxActive = 0;

    mockExecuteExecAction.mockImplementation(async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      const gate = deferred<string | null>();
      gates.push(gate);
      if (gates.length === 1) firstStarted.resolve();
      if (gates.length === 2) secondStarted.resolve();
      try {
        return await gate.promise;
      } finally {
        active--;
      }
    });

    const run = runPipeline({
      adapter: new TestAdapter(rows(2)),
      ref: REF,
      config: makeConfig(1),
      env: {},
    });

    await firstStarted.promise;
    expect(gates).toHaveLength(1);
    gates[0]!.resolve("done-0");

    await secondStarted.promise;
    expect(maxActive).toBe(1);
    gates[1]!.resolve("done-1");
    await run;
  });

  it("clamps invalid concurrency values to one", async () => {
    const firstGate = deferred<string | null>();
    const firstStarted = deferred<void>();
    const secondStarted = deferred<void>();
    let calls = 0;

    mockExecuteExecAction.mockImplementation(async () => {
      calls++;
      if (calls === 1) {
        firstStarted.resolve();
        return firstGate.promise;
      }
      secondStarted.resolve();
      return "done";
    });

    const run = runPipeline({
      adapter: new TestAdapter(rows(2)),
      ref: REF,
      config: makeConfig(-5),
      env: {},
    });

    await firstStarted.promise;
    expect(calls).toBe(1);
    firstGate.resolve("done");
    await secondStarted.promise;
    await run;
  });

  it("keeps actions sequential within each row", async () => {
    const firstActionGates = new Map<string, Deferred<string | null>>();
    const bothFirstActionsStarted = deferred<void>();
    const rowOneSecondActionStarted = deferred<void>();
    const calls: Array<{ row: string; action: string }> = [];

    mockExecuteExecAction.mockImplementation(async (action, context) => {
      const rowId = context.row.id!;
      calls.push({ row: rowId, action: action.id });
      if (action.id === "first") {
        const gate = deferred<string | null>();
        firstActionGates.set(rowId, gate);
        if (firstActionGates.size === 2) bothFirstActionsStarted.resolve();
        return gate.promise;
      }
      if (rowId === "1") rowOneSecondActionStarted.resolve();
      return `second-${rowId}`;
    });

    const config = makeConfig(2, [
      { id: "first", type: "exec", target: "first", command: "first" },
      { id: "second", type: "exec", target: "second", command: "second" },
    ]);
    const adapter = new TestAdapter([
      { id: "0", first: "", second: "" },
      { id: "1", first: "", second: "" },
    ]);
    const run = runPipeline({ adapter, ref: REF, config, env: {} });

    await bothFirstActionsStarted.promise;
    expect(calls.filter((call) => call.action === "second")).toHaveLength(0);

    firstActionGates.get("1")!.resolve("first-1");
    await rowOneSecondActionStarted.promise;
    expect(
      calls.filter((call) => call.row === "0").map((call) => call.action),
    ).toEqual(["first"]);

    firstActionGates.get("0")!.resolve("first-0");
    await run;
    expect(calls.filter((call) => call.row === "0")).toEqual([
      { row: "0", action: "first" },
      { row: "0", action: "second" },
    ]);
    expect(calls.filter((call) => call.row === "1")).toEqual([
      { row: "1", action: "first" },
      { row: "1", action: "second" },
    ]);
  });

  it("allows rows to complete out of input order", async () => {
    const gates = new Map<string, Deferred<string | null>>();
    const bothStarted = deferred<void>();
    const rowOneCompleted = deferred<void>();
    const completed: number[] = [];

    mockExecuteExecAction.mockImplementation(async (_action, context) => {
      const gate = deferred<string | null>();
      gates.set(context.row.id!, gate);
      if (gates.size === 2) bothStarted.resolve();
      return gate.promise;
    });

    const run = runPipeline({
      adapter: new TestAdapter(rows(2)),
      ref: REF,
      config: makeConfig(2),
      env: {},
      onRowComplete: (rowIndex) => {
        completed.push(rowIndex);
        if (rowIndex === 1) rowOneCompleted.resolve();
      },
    });

    await bothStarted.promise;
    gates.get("1")!.resolve("done-1");
    await rowOneCompleted.promise;
    expect(completed).toEqual([1]);

    gates.get("0")!.resolve("done-0");
    await run;
    expect(completed).toEqual([1, 0]);
  });

  it("continues other rows after an action fails", async () => {
    mockExecuteExecAction.mockImplementation(async (_action, context) => {
      if (context.row.id === "0") throw new Error("row zero failed");
      return "row one succeeded";
    });

    const adapter = new TestAdapter(rows(2));
    const result = await runPipeline({
      adapter,
      ref: REF,
      config: makeConfig(2),
      env: {},
    });

    expect(result.processedRows).toBe(2);
    expect(result.errors).toEqual([
      { rowIndex: 0, actionId: "work", error: "row zero failed" },
    ]);
    expect(adapter.writes).toEqual([
      { row: 3, column: "result", value: "row one succeeded" },
    ]);
  });

  it("does not claim new rows after abort", async () => {
    const gates: Array<Deferred<string | null>> = [];
    const twoStarted = deferred<void>();
    mockExecuteExecAction.mockImplementation(async () => {
      const gate = deferred<string | null>();
      gates.push(gate);
      if (gates.length === 2) twoStarted.resolve();
      return gate.promise;
    });

    const controller = new AbortController();
    const run = runPipeline({
      adapter: new TestAdapter(rows(4)),
      ref: REF,
      config: makeConfig(2),
      env: {},
      signal: controller.signal,
    });

    await twoStarted.promise;
    controller.abort();
    gates[0]!.resolve("done-0");
    gates[1]!.resolve("done-1");
    const result = await run;

    expect(mockExecuteExecAction).toHaveBeenCalledTimes(2);
    expect(result.processedRows).toBe(2);
    expect(result.skippedRows).toBe(2);
  });

  it("does not claim new rows after the tab is disabled", async () => {
    const gates: Array<Deferred<string | null>> = [];
    const twoStarted = deferred<void>();
    let enabled = true;
    mockExecuteExecAction.mockImplementation(async () => {
      const gate = deferred<string | null>();
      gates.push(gate);
      if (gates.length === 2) twoStarted.resolve();
      return gate.promise;
    });

    const run = runPipeline({
      adapter: new TestAdapter(rows(4)),
      ref: REF,
      config: makeConfig(2),
      env: {},
      checkEnabled: async () => enabled,
    });

    await twoStarted.promise;
    enabled = false;
    gates[0]!.resolve("done-0");
    gates[1]!.resolve("done-1");
    const result = await run;

    expect(mockExecuteExecAction).toHaveBeenCalledTimes(2);
    expect(result.processedRows).toBe(2);
  });

  it("serializes source-sheet writes", async () => {
    const adapter = new TestAdapter([
      { id: "0", result: "" },
      { id: "1", result: "" },
      { id: "2", result: "" },
    ]);
    const gates: Array<Deferred<void>> = [];
    const started = [deferred<void>(), deferred<void>(), deferred<void>()];
    let activeWrites = 0;
    let maxActiveWrites = 0;

    adapter.writeCellImpl = async () => {
      activeWrites++;
      maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
      const gate = deferred<void>();
      gates.push(gate);
      started[gates.length - 1]!.resolve();
      await gate.promise;
      activeWrites--;
    };

    const config = makeConfig(3, [
      {
        id: "copy",
        type: "formula",
        target: "result",
        expression: "row.id",
      },
    ]);
    const run = runPipeline({ adapter, ref: REF, config, env: {} });

    await started[0]!.promise;
    expect(gates).toHaveLength(1);
    gates[0]!.resolve();
    await started[1]!.promise;
    expect(gates).toHaveLength(2);
    gates[1]!.resolve();
    await started[2]!.promise;
    gates[2]!.resolve();
    await run;

    expect(maxActiveWrites).toBe(1);
    expect(adapter.writes).toHaveLength(3);
  });

  it("aggregates errors deterministically after out-of-order completion", async () => {
    const firstActionGates = new Map<string, Deferred<string | null>>();
    const bothStarted = deferred<void>();
    const rowOneCompleted = deferred<void>();

    mockExecuteExecAction.mockImplementation(async (action, context) => {
      const rowId = context.row.id!;
      if (action.id === "first") {
        const gate = deferred<string | null>();
        firstActionGates.set(rowId, gate);
        if (firstActionGates.size === 2) bothStarted.resolve();
        return gate.promise;
      }
      throw new Error(`second failed on row ${rowId}`);
    });

    const config = makeConfig(2, [
      { id: "first", type: "exec", target: "first", command: "first" },
      { id: "second", type: "exec", target: "second", command: "second" },
    ]);
    const adapter = new TestAdapter([
      { id: "0", first: "", second: "" },
      { id: "1", first: "", second: "" },
    ]);
    const run = runPipeline({
      adapter,
      ref: REF,
      config,
      env: {},
      onRowComplete: (rowIndex) => {
        if (rowIndex === 1) rowOneCompleted.resolve();
      },
    });

    await bothStarted.promise;
    firstActionGates.get("1")!.reject(new Error("first failed on row 1"));
    await rowOneCompleted.promise;
    firstActionGates.get("0")!.reject(new Error("first failed on row 0"));

    const result = await run;
    expect(result).toEqual({
      totalRows: 2,
      processedRows: 2,
      skippedRows: 0,
      updates: 0,
      errors: [
        { rowIndex: 0, actionId: "first", error: "first failed on row 0" },
        { rowIndex: 0, actionId: "second", error: "second failed on row 0" },
        { rowIndex: 1, actionId: "first", error: "first failed on row 1" },
        { rowIndex: 1, actionId: "second", error: "second failed on row 1" },
      ],
    });
  });
});
