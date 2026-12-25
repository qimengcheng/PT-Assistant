/**
 * 「以指定一条为基准找同尺寸同伴」的判据（`src/shared/bestReseed.ts` 的 `findReseedGroupOf`）。
 *
 * 钉两件事：
 * 1) 基准恒排第一 —— 辅种弹窗的基准取 `items[0]`，排错了整条「先下基准、再推其余」会挂到别的种子上；
 * 2) 分档只走传进来的 `sizeKey`，没有同伴 / 基准大小不可用时只返回基准自己，不把空大小凑成一档。
 */
import { describe, expect, it } from "vitest";

import { findAllReseedGroups, findReseedGroupOf, type IReseedGroupRow } from "@/shared/bestReseed.ts";

const row = (site: string, size: number | string, extra: Record<string, unknown> = {}): IReseedGroupRow & Record<string, unknown> => ({
  site,
  size,
  uniqueId: `${site}-${size}`,
  ...extra,
});

describe("findReseedGroupOf：以指定一行为基准收同档", () => {
  it("基准排第一，其余同尺寸按传入顺序跟在后面，不同尺寸不收", () => {
    const base = row("CaPT", 12.53);
    const rows = [row("蝴蝶", 8.02), base, row("PTSBao", 12.53), row("自由农场", 2.63), row("1PTBar", 12.53)];
    expect(findReseedGroupOf(rows, base)).toEqual([base, rows[2], rows[4]]);
    expect(findReseedGroupOf(rows, rows[0])).toEqual([rows[0]]);
  });

  it("基准不在 rows 里（或给了副本对象）仍以它为第一项，且按 uniqueId 排掉重复的自己", () => {
    const base = row("CaPT", 12.53);
    const copy = { ...base };
    const rows = [base, row("PTSBao", 12.53)];
    expect(findReseedGroupOf(rows, copy)).toEqual([copy, rows[1]]);
  });

  it("sizeKey 用显示值：两个字节数不同但显示同档的算同一份", () => {
    const display = (r: IReseedGroupRow) => Number(r.size).toFixed(2);
    const base = row("CaPT", 12.531);
    const rows = [base, row("PTSBao", 12.534), row("1PTBar", 12.6)];
    expect(findReseedGroupOf(rows, base, display)).toEqual([base, rows[1]]);
  });

  it("基准大小拿不出（缺失 / 0 / NaN）时只返回它自己，不和别的空大小行凑档", () => {
    const base = row("CaPT", 0);
    const rows = [row("PTSBao", 0), row("1PTBar", "not-a-size"), base];
    expect(findReseedGroupOf(rows, base)).toEqual([base]);
  });

  it("空列表 / null 也能用，仍返回基准自己（单条辅种那条路）", () => {
    const base = row("CaPT", 12.53);
    expect(findReseedGroupOf(null, base)).toEqual([base]);
    expect(findReseedGroupOf([], base)).toEqual([base]);
  });

  it("不把单站 / 大小异常的组混进 findAllReseedGroups 的口径里（同一份 sizeKey）", () => {
    const display = (r: IReseedGroupRow) => String(r.size);
    const rows = [row("CaPT", "12.53"), row("PTSBao", "12.53"), row("蝴蝶", "8.02")];
    // 全库最佳只有 12.53 那一档（≥2 站）；以单站那行为基准照样能取到它自己 + 同档同伴
    expect(findAllReseedGroups(rows, display).map((g) => g.size)).toEqual([12.53]);
    expect(findReseedGroupOf(rows, rows[2], display)).toEqual([rows[2]]);
    expect(findReseedGroupOf(rows, rows[0], display)).toEqual([rows[0], rows[1]]);
  });
});
