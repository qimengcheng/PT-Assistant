/**
 * qBittorrent 发送那一圈到底把 `contentLayout` 发没发出去。
 *
 * 为什么要有这一族（与 v0.110.4 那条同一课）：判据住在 `src/shared/reseedTargetDir.ts`，
 * 但**那个串要落到 `/torrents/add` 的表单里才有用**。只测纯函数时，把驱动里那三行删掉
 * 一样全绿 —— 而它坏起来是静默的：qBittorrent 认不出的值会退回「原始」布局，
 * 界面上照旧是那条 0% 已停止，与改之前一字不差。
 */
import { describe, expect, it } from "vitest";

import QBittorrent from "@ptd/downloader/entity/qBittorrent";
import type { CAddTorrentOptions } from "@ptd/downloader";

/** 只桩掉网络那一层：`addTorrent` 本体（拼表单那一段）是驱动真身 */
async function formOf(options: Partial<CAddTorrentOptions>): Promise<FormData> {
  const client = new QBittorrent({ id: "qb1" });
  let form: FormData | undefined;
  const stub = client as unknown as {
    request: (url: string, config: { data?: FormData }) => Promise<{ data: unknown }>;
  };
  stub.request = async (_url, config) => {
    form = config.data;
    return { data: "Ok." };
  };
  // 走 magnet 那一条支路：`localDownload` 关掉才不会去下 .torrent 文件
  await client.addTorrent("magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567", options);
  if (!form) throw new Error("addTorrent 压根没发出请求");
  return form;
}

describe("qBittorrent · /torrents/add 的 contentLayout", () => {
  it("报得出真名时原样发出去", async () => {
    const form = await formOf({
      addAtPaused: false,
      savePath: "/downloads/pt/玩具总动员4",
      advanceAddTorrentOptions: { contentLayout: "NoSubfolder" },
    });
    expect(form.get("contentLayout")).toBe("NoSubfolder");
    expect(form.get("savepath")).toBe("/downloads/pt/玩具总动员4");
  });

  it("认不出的串一律不发（发过去会被它静默退回「原始」，不如不发）", async () => {
    const form = await formOf({ addAtPaused: false, advanceAddTorrentOptions: { contentLayout: "NoCreateSubfolder" } });
    expect(form.get("contentLayout")).toBeNull();
  });

  it("没设这一项时表单里不出现这一格", async () => {
    const form = await formOf({ addAtPaused: false });
    expect(form.get("contentLayout")).toBeNull();
  });

  it("三个真名都放行：Original 也要能显式发（它是那一份枚举的一个成员，不是「没设」）", async () => {
    for (const value of ["Original", "Subfolder", "NoSubfolder"]) {
      const form = await formOf({ addAtPaused: false, advanceAddTorrentOptions: { contentLayout: value } });
      expect(form.get("contentLayout")).toBe(value);
    }
  });
});

/**
 * 添加成功后核对「顺序下载 / 先下载首尾」状态并补切。
 *
 * 2027-01-02 用户实测：日志里 `advanceAddTorrentOptions.sequentialDownload` 与
 * `firstLastPiecePrio` 都是 true，qB 任务上这两项仍是未勾。这里锁住兜底行为：
 * 只补「要求开、实际关」的那几项（切换接口是取反，已开的绝不能再调），且兜底失败不影响添加结论。
 */
describe("qBittorrent · 添加后核对顺序下载 / 先下载首尾", () => {
  type Call = { url: string; config: { method?: string; params?: Record<string, unknown>; data?: FormData } };

  async function addWith(flags: {
    seq_dl?: boolean;
    f_l_piece_prio?: boolean;
    infoMissing?: boolean;
    infoThrows?: boolean;
  }): Promise<{ result: { success: boolean; id?: string }; calls: Call[] }> {
    const client = new QBittorrent({ id: "qb1" });
    const calls: Call[] = [];
    const stub = client as unknown as {
      request: (url: string, config?: Call["config"]) => Promise<{ data: unknown }>;
    };
    stub.request = async (url, config = {}) => {
      calls.push({ url, config });
      if (url === "/torrents/add") {
        return {
          data: { success_count: 1, failure_count: 0, pending_count: 0, added_torrent_ids: ["abc123"] },
        };
      }
      if (url === "/torrents/info") {
        if (flags.infoThrows) throw new Error("boom");
        if (flags.infoMissing) return { data: [] };
        return {
          data: [
            {
              hash: "abc123",
              seq_dl: flags.seq_dl ?? false,
              f_l_piece_prio: flags.f_l_piece_prio ?? false,
            },
          ],
        };
      }
      return { data: "" };
    };
    const result = await client.addTorrent("magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567", {
      addAtPaused: false,
      advanceAddTorrentOptions: { sequentialDownload: true, firstLastPiecePrio: true },
    });
    return { result, calls };
  }

  const togglesOf = (calls: Call[]) =>
    calls.filter((c) => c.url.startsWith("/torrents/toggle")).map((c) => c.url);

  it("两项都没落上：各补切一次，切的是刚加进去的那个任务", async () => {
    const { result, calls } = await addWith({ seq_dl: false, f_l_piece_prio: false });
    expect(result.success).toBe(true);
    expect(togglesOf(calls)).toEqual([
      "/torrents/toggleSequentialDownload",
      "/torrents/toggleFirstLastPiecePrio",
    ]);
    for (const c of calls.filter((x) => x.url.startsWith("/torrents/toggle"))) {
      expect(c.config.method).toBe("post");
      expect(c.config.data?.get("hashes")).toBe("abc123");
    }
  });

  it("只差其中一项：只补那一项（另一项已开，绝不能再切回去）", async () => {
    const a = await addWith({ seq_dl: true, f_l_piece_prio: false });
    expect(togglesOf(a.calls)).toEqual(["/torrents/toggleFirstLastPiecePrio"]);
    const b = await addWith({ seq_dl: false, f_l_piece_prio: true });
    expect(togglesOf(b.calls)).toEqual(["/torrents/toggleSequentialDownload"]);
  });

  it("两项本来就落上了：一次切换都不调", async () => {
    const { calls } = await addWith({ seq_dl: true, f_l_piece_prio: true });
    expect(togglesOf(calls)).toEqual([]);
  });

  it("查不到任务或查询报错：吞掉，不算添加失败", async () => {
    for (const flags of [{ infoMissing: true }, { infoThrows: true }]) {
      const { result, calls } = await addWith({ ...flags, seq_dl: false, f_l_piece_prio: false });
      expect(result.success).toBe(true);
      expect(togglesOf(calls)).toEqual([]);
    }
  });
});
