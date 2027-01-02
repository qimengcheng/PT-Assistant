/**
 * 「换基准之后，原来那条基准在下载器里的那一条要不要删掉」的判据。
 *
 * 单独一份是为了让它能被 Node 断言引用（判据住在 .vue 里就进不了用例，也进不了反证）。
 *
 * 来由（用户 2026-10-20）：「替换基准后自动把原基准任务从下载器删除并自动发送新基准，
 * 把原来设为基准并发送的按钮删掉，因为设为基准后就会自动发送」。
 * 他要的是「换下载源」这一动作一次做完：旧的那条（往往是下不动 / 只下了一部分的那条）
 * 从下载器清掉，新的那条去下。
 *
 * 三条口径写在这里，不在组件里各判各的：
 * ① **只删任务记录，绝不删数据文件** —— 这一批所有副本挂的就是那一份数据，
 *    删文件等于把整件事拆掉（调用点必须传 `removeData: false`）；
 * ② 拿不准的一律**不删**：没记 infoHash、新旧是同一条、同一条还被别的行 / 别的任务挂着、
 *    下载器连不上、下载器里根本没有这一条。这五档的代价都是「原基准还留在下载器里」，
 *    而误删的代价是「把一条正在做种的种子停了」—— 两边不对称；
 * ③ 每一档都要说得出**为什么没删**（界面那句提示直接读这里返回的档位）。
 *
 * 判「下载器里有没有这一条」比的是 hash，而真正删的时候要的是**下载器报的 id**
 * （qBittorrent 那边两者相同，Aria2 那边 id 是数字 gid、与 infoHash 无关）。
 * 所以 `removed` 那一档必须把 id 一起交回去：调用点只查一次表，也拿不到
 * 「判过了却没有 id」这种中间状态。
 */

/** 五档「不删」的原因；界面那句提示按它拼 i18n 键 `KeepUploadTask.rebase.keep.<这一档>` */
export type TOldBaseHoldReason = "noHash" | "sameAsNew" | "shared" | "unreachable" | "notFound";

export interface IOldBaseRemovalInput<TId> {
  /** 原基准那一条的 infoHash（任务里记的那份） */
  oldHash?: string;
  /** 换上来那一条的 infoHash：与旧的同一条时删下去就是把刚发出去的那条删掉 */
  newHash?: string;
  /** 这个任务里**除它自己之外**还有几条挂着同一个 hash */
  sameInTask: number;
  /** 别的任务里挂着同一个 hash 的条数（同一台下载器才算，跨下载器互不影响） */
  sameInOtherTasks: number;
  /** 那台下载器报回来的全部条目（infoHash 原样 + 删除要用的 id）；`null` = 这台连不上，列表压根没拿到 */
  downloaderEntries: Array<{ hash?: string; id: TId }> | null;
}

export type TOldBaseRemoval<TId> = { outcome: "removed"; id: TId } | { outcome: TOldBaseHoldReason };

/** 判定顺序本身就是判据的一部分：先认「没对象」，再认「有对象但删了会伤到别人」，最后才看列表 */
export function decideOldBaseRemoval<TId>(input: IOldBaseRemovalInput<TId>): TOldBaseRemoval<TId> {
  const oldHash = String(input.oldHash ?? "").toLowerCase();
  if (!oldHash) return { outcome: "noHash" };
  if (oldHash === String(input.newHash ?? "").toLowerCase()) return { outcome: "sameAsNew" };
  if (input.sameInTask > 0 || input.sameInOtherTasks > 0) return { outcome: "shared" };
  if (input.downloaderEntries === null) return { outcome: "unreachable" };
  const hit = input.downloaderEntries.find((one) => String(one.hash ?? "").toLowerCase() === oldHash);
  if (!hit) return { outcome: "notFound" };
  return { outcome: "removed", id: hit.id };
}

/**
 * 「换基准过渡标记」（`task.rebaseTo`）多久作废。
 *
 * 页面发种子那一步最长是「回站点取 .torrent 的 30 秒超时 + 交给下载器」，10 分钟给足余量；
 * 页面中途被关掉 / 崩掉时也不会把任务一直锁住（过期后后台按正常规则走）。
 */
export const REBASE_TO_TTL_MS = 10 * 60 * 1000;

/**
 * 这条任务此刻是不是正处在「用户点了设为基准、还没落盘」的过渡期。
 * 判据读 `task.rebaseTo` 的 hash 与时刻：没写、或已经超过 `REBASE_TO_TTL_MS` 都算不在过渡期。
 */
export function isRebaseInFlight(
  task: { rebaseTo?: { hash?: string; at?: number } } | undefined,
  now: number,
): boolean {
  const hash = String(task?.rebaseTo?.hash ?? "").trim();
  const at = Number(task?.rebaseTo?.at ?? 0);
  if (!hash || !Number.isFinite(at) || at <= 0) return false;
  return now - at <= REBASE_TO_TTL_MS;
}

/**
 * 过渡期里「要换上去的那一条」的 infoHash（小写）；不在过渡期返回空串。
 * 页面与后台都拿它覆盖 `items[0]` 来认基准（判 isBase / 不暂停）。
 */
export function rebaseTargetHash(
  task: { rebaseTo?: { hash?: string; at?: number } } | undefined,
  now: number,
): string {
  return isRebaseInFlight(task, now) ? String(task!.rebaseTo!.hash).trim().toLowerCase() : "";
}

/** 后台替「换基准待删旧基准」重试删除时，失败到这个次数就放弃（否则每分钟撞一次） */
export const PENDING_OLD_BASE_MAX_TRIES = 3;

/**
 * 后台那一轮对「换基准欠下的旧基准待办」该做什么。
 *
 * 顺序与理由：
 * 1. **新基准得先确认站在下载器里且不是故障状态**（没有报错、文件没缺）。旧基准的删除是
 *    不可逆的那一半，新的还没接上就清掉旧的，一旦新基准是坏的（missingFiles / error），
 *    这一批就两条都不在了 —— 与换基准本身「发成功才删」同一个理由；
 * 2. 能删就删（判据仍是 `decideOldBaseRemoval`，原样复用：共用 / 同一条 / 没记 hash
 *    一律不删）；
 * 3. 其余各档都能给出结论 —— 要么删掉，要么**永远不用删**（已经不在下载器里了、被别人共用、
 *    新旧同一条），于是待办就地清掉。只有「下载器连不上 / 新基准还没露面」才是等下一轮。
 */
export type TPendingOldBaseAction<TId> =
  | { kind: "wait"; reason: "unreachable" | "newBaseNotReady" }
  | { kind: "clear"; reason: TOldBaseHoldReason }
  | { kind: "remove"; id: TId };

export function planPendingOldBaseRemoval<TId>(input: {
  /** 待删的旧基准 hash（待办里那个） */
  pendingHash?: string;
  /** 现在的新基准 hash（`items[0]` 或 `baseLocal`） */
  newHash?: string;
  /** 新基准此刻在下载器列表里吗（查到了这一条） */
  newBasePresent: boolean;
  /** 新基准状态正常吗（不是报错 / 文件缺失） */
  newBaseHealthy: boolean;
  /** 这一轮拿到下载器列表了吗 */
  reachable: boolean;
  sameInTask: number;
  sameInOtherTasks: number;
  downloaderEntries: Array<{ hash?: string; id: TId }> | null;
}): TPendingOldBaseAction<TId> {
  if (!input.reachable || input.downloaderEntries === null) return { kind: "wait", reason: "unreachable" };
  if (!input.newBasePresent || !input.newBaseHealthy) return { kind: "wait", reason: "newBaseNotReady" };

  const decision = decideOldBaseRemoval({
    oldHash: input.pendingHash,
    newHash: input.newHash,
    sameInTask: input.sameInTask,
    sameInOtherTasks: input.sameInOtherTasks,
    downloaderEntries: input.downloaderEntries,
  });
  if (decision.outcome === "removed") return { kind: "remove", id: decision.id };
  if (decision.outcome === "unreachable") return { kind: "wait", reason: "unreachable" };
  return { kind: "clear", reason: decision.outcome };
}
