import { describe, expect, it } from "vitest";
import type {
  Adapter,
  CellUpdate,
  ExecutionContext,
  PipelineConfig,
  Row,
  SheetRef,
  WriteAction,
} from "../types.js";
import { executeWrite } from "../write-action.js";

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

class StatefulAdapter implements Adapter {
  readonly batches: Array<{ tab: string; updates: CellUpdate[] }> = [];
  readonly readCalls = new Map<string, number>();
  writeBatchImpl?: (tab: string) => Promise<void>;

  constructor(
    private readonly tabData: Map<string, Row[]>,
    private readonly tabHeaders: Map<string, string[]>,
  ) {}

  async readRows(ref: SheetRef): Promise<Row[]> {
    const tab = ref.sheetName ?? "Sheet1";
    this.readCalls.set(tab, (this.readCalls.get(tab) ?? 0) + 1);
    return (this.tabData.get(tab) ?? []).map((row) => ({ ...row }));
  }

  async writeCell(): Promise<void> {}

  async writeBatch(ref: SheetRef, updates: CellUpdate[]): Promise<void> {
    const tab = ref.sheetName ?? "Sheet1";
    this.batches.push({ tab, updates });
    await this.writeBatchImpl?.(tab);

    const headers = this.tabHeaders.get(tab) ?? [];
    const data = this.tabData.get(tab) ?? [];
    for (const update of updates) {
      const dataIndex = update.row - 2;
      while (data.length <= dataIndex) data.push({});
      if (headers.includes(update.column)) {
        data[dataIndex]![update.column] = update.value;
      }
    }
    this.tabData.set(tab, data);
  }

  async readConfig(): Promise<PipelineConfig | null> {
    return null;
  }

  async writeConfig(): Promise<void> {}

  async getHeaders(ref: SheetRef): Promise<string[]> {
    const tab = ref.sheetName ?? "Sheet1";
    const headers = this.tabHeaders.get(tab);
    if (!headers) throw new Error(`Unknown tab ${tab}`);
    return headers;
  }

  getRows(tab: string): Row[] {
    return this.tabData.get(tab) ?? [];
  }
}

const SPREADSHEET_ID = "sheet-id";

function action(
  destTab: string,
  overrides: Partial<WriteAction> = {},
): WriteAction {
  return {
    id: `write_${destTab}`,
    type: "write",
    target: "write_status",
    destTab,
    columns: {
      Name: "{{row.name}}",
      Email: "{{row.email}}",
    },
    ...overrides,
  };
}

function context(name: string, email: string): ExecutionContext {
  return { row: { name, email }, env: {} };
}

function options(adapter: Adapter) {
  return { adapter, spreadsheetId: SPREADSHEET_ID };
}

describe("write action destination locking", () => {
  it("allocates different rows for concurrent appends to one tab", async () => {
    const adapter = new StatefulAdapter(
      new Map([["Leads", []]]),
      new Map([["Leads", ["Name", "Email"]]]),
    );
    const firstWriteStarted = deferred<void>();
    const releaseFirstWrite = deferred<void>();
    let writes = 0;
    adapter.writeBatchImpl = async () => {
      writes++;
      if (writes === 1) {
        firstWriteStarted.resolve();
        await releaseFirstWrite.promise;
      }
    };

    const writesPromise = Promise.all([
      executeWrite(
        action("Leads"),
        context("Alice", "alice@example.com"),
        options(adapter),
      ),
      executeWrite(
        action("Leads"),
        context("Bob", "bob@example.com"),
        options(adapter),
      ),
    ]);

    await firstWriteStarted.promise;
    expect(adapter.readCalls.get("Leads")).toBe(1);
    releaseFirstWrite.resolve();
    await writesPromise;

    expect(adapter.batches.map((batch) => batch.updates[0]!.row)).toEqual([
      2, 3,
    ]);
    expect(adapter.getRows("Leads")).toHaveLength(2);
  });

  it("does not duplicate a concurrent upsert match", async () => {
    const adapter = new StatefulAdapter(
      new Map([["Leads", []]]),
      new Map([["Leads", ["Name", "Email"]]]),
    );
    const firstWriteStarted = deferred<void>();
    const releaseFirstWrite = deferred<void>();
    let writes = 0;
    adapter.writeBatchImpl = async () => {
      writes++;
      if (writes === 1) {
        firstWriteStarted.resolve();
        await releaseFirstWrite.promise;
      }
    };
    const upsert = action("Leads", {
      mode: "upsert",
      upsertMatch: { column: "Email", value: "{{row.email}}" },
    });

    const writesPromise = Promise.all([
      executeWrite(
        upsert,
        context("Alice", "shared@example.com"),
        options(adapter),
      ),
      executeWrite(
        upsert,
        context("Alice Updated", "shared@example.com"),
        options(adapter),
      ),
    ]);

    await firstWriteStarted.promise;
    expect(adapter.readCalls.get("Leads")).toBe(1);
    releaseFirstWrite.resolve();
    await writesPromise;

    expect(adapter.batches.map((batch) => batch.updates[0]!.row)).toEqual([
      2, 2,
    ]);
    expect(adapter.getRows("Leads")).toEqual([
      { Name: "Alice Updated", Email: "shared@example.com" },
    ]);
  });

  it("allows different destination tabs to write concurrently", async () => {
    const adapter = new StatefulAdapter(
      new Map([
        ["Leads", []],
        ["Accounts", []],
      ]),
      new Map([
        ["Leads", ["Name", "Email"]],
        ["Accounts", ["Name", "Email"]],
      ]),
    );
    const bothWritesStarted = deferred<void>();
    const releases = new Map<string, Deferred<void>>();
    let activeWrites = 0;
    let maxActiveWrites = 0;
    adapter.writeBatchImpl = async (tab) => {
      activeWrites++;
      maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
      const release = deferred<void>();
      releases.set(tab, release);
      if (releases.size === 2) bothWritesStarted.resolve();
      await release.promise;
      activeWrites--;
    };

    const writesPromise = Promise.all([
      executeWrite(
        action("Leads"),
        context("Alice", "alice@example.com"),
        options(adapter),
      ),
      executeWrite(
        action("Accounts"),
        context("Acme", "hello@acme.com"),
        options(adapter),
      ),
    ]);

    await bothWritesStarted.promise;
    expect(maxActiveWrites).toBe(2);
    releases.get("Leads")!.resolve();
    releases.get("Accounts")!.resolve();
    await writesPromise;
  });
});
