/**
 * 搜索页「以某条为基准辅种」这一条路径上的两个小入口（基准行按钮 / 勾选一条后的 chip 共用）。
 *
 * 判据本身在 `shared/bestReseed.ts` 的 `findReseedGroupOf`，这里只钉住「界面该传哪个 sizeKey」：
 * **必须是列表里那一格用的同一个 `formatSize`**，否则大小显示一样的两行（各站精度不同，
 * 差几千字节）凑不到一组 —— 理由与 `bestReseed.ts` 文件头那段是同一件事。
 * 两个调用点（行内按钮、选中提示 chip）必须走这里，不许各写一份 `formatSize(row.size)`。
 */
import { formatSize } from "@/options/utils.ts";
import { findReseedGroupOf, type IReseedGroupRow } from "@/shared/bestReseed.ts";

/** 列表里「大小」那一列的显示值，作为分档键 */
export function searchReseedSizeKey<T extends IReseedGroupRow>(row: T): string {
  return String(formatSize(row.size ?? 0));
}

/** 以 `pivot` 为基准，取出「它 + 同尺寸其余行」；第一项恒为 `pivot`（辅种弹窗的基准取 items[0]） */
export function searchReseedGroupAround<T extends IReseedGroupRow>(rows: T[] | null | undefined, pivot: T): T[] {
  return findReseedGroupOf(rows, pivot, searchReseedSizeKey);
}
