/**
 * 页面整条写回任务时，后台独占的那两块（`autoState` / `pendingOldBase`）以存储为准。
 *
 * 为什么要有 `pendingOldBase` 这一条（v0.139.3）：后台删掉旧基准后会把它清掉，而页面手里
 * 还是上一次刷新读到的快照 —— 整条写回若把旧快照带回来，已清的待办会复活，后台下一轮
 * 又去下载器找那条已经不在的旧基准（无害但一直撞），更糟的是页面快照可能比存储更旧、
 * 把待办写丢。所以它和 `autoState` 一样只认存储。
 *
 * `rebaseTo`（换基准过渡标记，v0.139.4）同理：页面在发新基准之前写下、落盘后清掉。
 * 整条写回若把它抹掉或复活，后台就会把刚换上去的新基准当成「还在下载的辅种条目」去暂停。
 */
import { describe, expect, it } from "vitest";

import { mergeTaskPreservingAutoState } from "@/shared/keepUploadTaskSave.ts";

type TTask = {
  id: string;
  autoState?: unknown;
  pendingOldBase?: unknown;
  rebaseTo?: unknown;
  autoReseed?: boolean;
};

const stored: TTask = {
  id: "t1",
  autoState: { baseSentAt: 111 },
  pendingOldBase: { hash: "aa", at: 1 },
  rebaseTo: { hash: "bb", at: 2 },
};
const incoming: TTask = {
  id: "t1",
  autoState: { baseSentAt: 0 },
  pendingOldBase: undefined,
  rebaseTo: undefined,
};

describe("整条写回任务时保住后台独占的字段", () => {
  it("autoState 与 pendingOldBase 都取存储里那份，页面带来的旧快照不生效", () => {
    const merged = mergeTaskPreservingAutoState(stored, incoming);
    expect(merged.autoState).toEqual({ baseSentAt: 111 });
    expect(merged.pendingOldBase).toEqual({ hash: "aa", at: 1 });
  });

  it("rebaseTo 同样以存储为准：存储里有就保住，页面旧快照抹不掉", () => {
    const merged = mergeTaskPreservingAutoState(stored, incoming);
    expect(merged.rebaseTo).toEqual({ hash: "bb", at: 2 });
  });

  it("存储里已经清掉的 pendingOldBase / rebaseTo 不许被页面旧快照复活", () => {
    const merged = mergeTaskPreservingAutoState(
      { id: "t1", autoState: { baseSentAt: 111 } },
      {
        id: "t1",
        autoState: {},
        pendingOldBase: { hash: "aa", at: 1 },
        rebaseTo: { hash: "bb", at: 2 },
      },
    );
    expect("pendingOldBase" in merged).toBe(false);
    expect("rebaseTo" in merged).toBe(false);
  });

  it("页面改的其它字段照常以页面为准", () => {
    const merged = mergeTaskPreservingAutoState(
      { ...stored, autoReseed: true },
      { ...incoming, autoReseed: false },
    );
    expect(merged.autoReseed).toBe(false);
  });
});
