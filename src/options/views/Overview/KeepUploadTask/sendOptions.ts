/**
 * 辅种任务页发给下载器那份选项里，和普通下载不一样的那一处：**跳过校验**。
 *
 * 单独成模块只为了能直接跑断言（`.tmp-build/keep-upload-send-test.mjs` 用 Node 直接 import，
 * 不用 loader）：住在组件里时，验它得起一整个 vite 台架挂真页面 + 假 store。
 *
 * 为什么这里可以跳、普通下载不可以：辅种任务在**建任务那一步**已经比过内容了 ——
 * `SearchEntity/KeepUploadDialog.vue` 走的是三层指纹（`src/shared/fingerprint/`），
 * 只有第 2 层（文件清单指纹）一致才自动选中基准，其余都要用户当场确认。
 * 所以发送时那一遍全量哈希不是在做判断，只是把几十 G 再读一遍（用户 2026-10-09：
 * 「发送到下载器必须是跳过校验，不然每一个都要校验半天」）。
 */
import type { CAddTorrentOptions } from "@ptd/downloader";

/** qBittorrent 那个高级选项的键名（`packages/downloader/entity/qBittorrent.ts:106`） */
export const SKIP_CHECKING_KEY = "skip_checking";

/**
 * 打上跳过校验。**故意不按下载器类型判**：qBittorrent 和 Deluge 都只遍历自己声明过的那批
 * 布尔键（`qBittorrent.ts:504-508`、`Deluge.ts:366-383`），别的客户端要么不读
 * `advanceAddTorrentOptions`，要么把这个不认识的键直接忽略 —— 传过去不会坏，
 * 只是不生效。用类型名建一张白名单反而会在新增下载器时静默漏掉它。
 *
 * 返回新对象，不改调用方传进来的那份（任务里存的 `downloadOptions.addTorrentOptions`
 * 是同一条引用，改坏了会跟着写回存储）。
 */
export function withReseedSkipChecking(options: CAddTorrentOptions): CAddTorrentOptions {
  return {
    ...options,
    advanceAddTorrentOptions: {
      ...(options.advanceAddTorrentOptions ?? {}),
      [SKIP_CHECKING_KEY]: true,
    },
  };
}

/**
 * 辅种推送要跟着下载器设置继承的那几个「下载顺序」开关的键名。
 *
 * qBittorrent 与 Deluge 的键名不同，两组都带上：客户端只遍历自己声明过的那批布尔键
 * （`qBittorrent.ts:486-500`、`Deluge.ts:366-383`），不认识的键会被直接忽略（与上面
 * `withReseedSkipChecking` 同一条口径，不按下载器类型建白名单）。
 */
export const RESEED_INHERITED_ADVANCE_KEYS = [
  "sequentialDownload",
  "firstLastPiecePrio",
  "sequential_download",
  "prioritize_first_last_pieces",
] as const;

/**
 * 辅种推送时默认勾上「按顺序下载 / 先下载首尾文件块」。
 *
 * 用户 2026-12-27 的要求是「辅种任务推送的时候，能自动勾选『按顺序下载』和『首先下载首尾』吗？」；
 * 2027-01-02 他发现推送过去的种子那两项还是没勾 —— 上一版做成了「跟着下载器设置走」，而下载器设置里
 * 这两颗开关默认是关的，没人去勾就永远带不出去。所以这里改成**默认就是开**：每次辅种推送都带上，
 * 不依赖下载器设置里勾没勾。
 *
 * 仍然只动这几颗，不整包继承下载器的 `advanceAddTorrentOptions`：
 * - `skip_checking` 归下面那档管 —— 基准那条不许跳过校验（见 `skipCheckingFor`）；
 * - `autoTMM` 会把辅种算好的 `savePath`（数据实际所在目录，见 `reseedTargetDir.ts`）顶掉；
 * - 其余（Deluge 的 `seed_mode` / `auto_managed` / `super_seeding` 等）在辅种里没有对应语义。
 *
 * 任务自己记过的 `advanceAddTorrentOptions` 里的其它键（如 `contentLayout`）原样保留；
 * 这几个顺序开关则**一律置为开** —— 用户 2027-01-02 明确要的是推送时就默认勾上，
 * 不该被任何一份旧配置里的 false 盖回去。
 */
export function withReseedOrderSwitches(options: CAddTorrentOptions): CAddTorrentOptions {
  const next: Record<string, unknown> = { ...(options.advanceAddTorrentOptions ?? {}) };
  for (const key of RESEED_INHERITED_ADVANCE_KEYS) {
    next[key] = true;
  }
  return {
    ...options,
    advanceAddTorrentOptions: next,
  };
}

/**
 * 这一条到底该不该跳过校验（用户 2026-10-09：「点击发送基准种子的时候就别跳过校验了啊，
 * 都是基准种子了，那说明还没下嘛」）。
 *
 * 只有「列表第一条 + 基准不在下载器里」那一条是真要下全量的：跳过校验等于告诉 qBittorrent
 * 「数据我盘上已经有了」，于是那条基准可能挂着不完整的数据被当成 100%，而后面所有辅种都是拿
 * 这份错数据去挂的 —— 比慢一点校验严重得多。
 *
 * 基准来自下载器（baseLocal）那种任务不适用这条：那一条根本不会发送（界面那颗是灰的），
 * 发出去的每一条都是「内容已在盘上、只差再挂一站」，照旧跳过。
 */
export function skipCheckingFor(task: { baseLocal?: unknown }, item: unknown, firstListEntry: unknown): boolean {
  return !!task.baseLocal || item !== firstListEntry;
}
