/**
 * 辅种任务相关类型定义
 */

import type { TSiteID } from "@ptd/site";
import type { TDownloaderKey } from "./metadata.ts";
import type { CAddTorrentOptions } from "@ptd/downloader";

// 进度阶段与那一条的结论这两个类型，住在 `seedVerify.ts`（判据和它的类型在一起，那份能直接跑
// Node 断言）。这里**只 import type**：构建时整条擦除，不会把 views 目录拖进 service worker 的
// 运行时图（AGENTS §3.2 那条铁律）。抄第二份类型定义才是坑 —— 判据改档位时两边会静默分家。
import type { IReseedItemStatus, TReseedStage } from "@/options/views/Overview/KeepUploadTask/seedVerify.ts";

export type TKeepUploadTaskKey = string;

/**
 * 辅种任务中的种子项
 */
export interface IKeepUploadTaskItem {
  site: TSiteID; // 站点id
  /**
   * 这颗种子在**它自己那个站上**的 id。
   *
   * 必须有：有 7 个站的下载链接不是从详情页 `link` 拿的，而是拿这个 id 去换
   * （`yemapt` / `mteam` / `yzyy` / `exttorrents` / `hhanclub` / `secretcinema` / `sjtu`，
   * 判据见各站定义的 `getTorrentDownloadLink`）。没记这一项时它们发送会失败，
   * 而站点回的是 `{ success: false }` 不带原因，界面上只剩一句兜底的 "xxx API request failed"
   * —— 看着像账号或网络坏了，其实是我们少传了一个字段（他 2026-10-10 那条 yemapt 就是这个）。
   * 这一版之前建的任务没有它，补不出来（只能重建那一条任务）。
   */
  id?: string | number;
  title: string; // 标题
  subTitle?: string; // 副标题
  category?: string | number; // 分类（用于展开下载路径和标签模板）
  link: string; // 详情页链接
  url: string; // 种子下载链接
  size: number; // 大小
  seeders?: number; // 上传者数量
  leechers?: number; // 下载者数量
  /**
   * 这颗种子自己的 infoHash —— 回查下载器时用它当对账的键（`getClientTorrents` 那条列表里
   * 认的是 `CTorrent.infoHash`）。
   *
   * 建任务那一步就有这个值：每条子种子都要下载 .torrent 算三层指纹（`ITorrentInfoForVerification.infoHash`），
   * 不记下来就得再下一遍。**旧任务没有这一项**，界面上那一条会写「未记录 infoHash」而不是假装查过。
   */
  hash?: string;
  // 旧版本 / 别的会话写进任务里的未知字段要能原样往返，所以这里必须留一个索引签名。
  // 用 unknown 不用 any：读已声明的字段照旧是它们自己的类型（声明优先于索引签名），
  // 只有真去读一个没声明的键时才会拿到 unknown、逼你看一眼。
  [key: string]: unknown; // 其他属性
}

/**
 * 辅种任务下载选项
 */
export interface IKeepUploadTaskDownloadOptions {
  downloaderId: TDownloaderKey; // 下载器id
  savePath?: string; // 保存路径
  clientName?: string; // 下载器名称（用于显示）
  addTorrentOptions?: Partial<CAddTorrentOptions>; // 其他下载选项
}

/**
 * 「基准种子在下载器里」时记下的那一条本地种子。
 *
 * 为什么要有这一块：只勾中一颗站点种子来辅种时，数据早就在下完的那颗种子里了，
 * 基准不是本任务的任何一条 items —— 任务里那一条要发的就是「拿已有数据去挂这一站」。
 * 没有这个标记的话，任务页会按老规矩把 items[0] 当基准再发一遍（那就是重复添加）。
 * 只存展示与对账要用的三样：hash 用来日后回查下载器，name/savePath 用来说清是哪条。
 */
export interface IKeepUploadTaskLocalBase {
  hash: string;
  name: string;
  savePath?: string;
  /**
   * 用户挑的处置是「把本地这份搬到任务目录」，而不是改任务目录。
   *
   * 这只是一位**意图记录**：发送那道闸看的不是它，而是基准此刻实际在不在任务目录里
   * （判据在 `src/shared/reseedPath.ts`）。搬几十万行的数据要几分钟，靠一个布尔值当"已完成"
   * 会把种子推到还没落地的目录上。界面上它用来把提示从「请选一种处置」换成「正在搬，搬完自动继续」。
   */
  moveToTaskPath?: boolean;
  /**
   * 最近一次回查/盯梢时**拿到了下载器的列表，而列表里没有这条基准** —— 也就是基准那条种子
   * 已经不在下载器里了（被删掉、或当初建任务时就是从一份过期的本地指纹索引里挑出来的）。
   *
   * 为什么要单独记一位：界面上那句「目录不一致」读的是 `baseLocal.savePath`，而它只有在
   * 下载器报回一个新路径时才会被刷（`refreshBaseLocalPaths`）。基准都不在场，那个值就永远刷不到，
   * 于是提示会挂成一句**再也不会变的假话**（用户 2026-11-01：「这个其实已经移动完了，但是界面上还是卡在这里」）。
   * 有这一位，界面才能改口说「基准已不在下载器，无法核对目录」。
   *
   * ⚠️ 它**不参与发送那道闸**：基准不在场，其余条目带 `skip_checking` 推下去就是 0% 卡住，
   * 拦住是对的；本轮改的只是那句说法，不是那道闸（口径同 v0.117.1「修说法不修数字」）。
   * 只有真的拿到过列表才写它 —— 下载器连不上时不写，那是「查不了」不是「没有」。
   *
   * 名字不叫 `absent`：`TFingerprintVerdict.absent` 是另一件事（本地有可比条目但都没匹配上），
   * 这两个词在辅种这一片挨得太近。
   */
  missingInClient?: boolean;
  /**
   * 建任务那一刻判出来的：基准的 `content_path` 指的是**一个文件**，而不是一个目录
   * （单文件种那一档，判据在 `src/shared/reseedTargetDir.ts` 的 ④）。
   *
   * 为什么必须记下来：目录一致性那道判据（`pickBaseDataPath`）手上只有下载器报的两条路径，
   * 而 `content_path` 长成 `…/目录/文件` 时，它既可能是「单文件种躺在子目录里」（数据就在父目录，
   * 任务目录定成父目录是对的），也可能是「多文件种的顶层目录本身」（数据在那个目录**里面**）。
   * 两种形状字面上分不开，猜错就会把一条真的「目录不一致」判成一致、把该给的提示和该拦的发送一起放掉。
   *
   * **没有这一项 = 按改之前读**（存量任务一律不受影响，它们也不是这一档建出来的）。
   */
  contentIsFile?: boolean;
  /**
   * 这一份基准数据是**哪一个站**的那一条。
   *
   * 只有「把某一条待辅条目提成新基准」那一路写得出来（`shared/reseedPromoteBase.ts`）：
   * 那一刻被提上去的那一条就在手上，它自己带着 `site`，所以「基准属于哪个站」是一个事实而不是猜。
   * 建任务那一路（基准取自下载器已有的那条）**没有**这一项 —— 那一条是从本地指纹索引里挑的，
   * 它挂的站要靠 tracker 反解、可能为空也可能多个，猜错就把界面那一格指到另一个站。
   *
   * 为什么界面上要在乎它：任务行「站点」那一列取的是 `items[0].site`，而 `baseLocal` 型任务的
   * 基准压根不在这份列表里 —— 换过基准之后，那一列照旧是第一条目那个站（=换之前显示的那一个），
   * 读起来就像「图标还是老基准的站」（用户 2026-11-01）。有了这一项，那一列跟着新基准走。
   *
   * **没有这一项 = 按改之前读**（存量任务与建任务那一路新建的都不受影响）。
   */
  site?: TSiteID;
}

/**
 * 「自动辅种」这条任务走到哪一步了 —— 后台每分钟醒一次，靠这一片判断「该发哪一步、发过没有」，
 * 所以它必须落盘：service worker 每 30 秒就被浏览器杀掉，内存里存不住任何东西。
 *
 * 只存**进度**和**去重用的数**：每一步都是「做过一次就不再做过」。
 * 两个例外是给人看的时间 —— `lastRunAt`（排查用）和 `completedAt`（列表里那一列「完成时间」）。
 */
export interface IKeepUploadTaskAutoState {
  /** 基准那条已经发出去的时刻。没有这一项 = 还没发过（下一轮就发） */
  baseSentAt?: number;
  /** 发基准失败过几次。失败不记 `baseSentAt`，靠这个数封顶重试次数，否则下载器没网时每分钟撞一次 */
  baseSendFails?: number;
  /**
   * 除基准外那些**整体**发完的时刻 —— 全部成功时才写，所以它现在的意思是「一批都发出去了」，
   * 不再是「这一批试过了」。逐条的去重看下面 `othersSent`。
   */
  othersSentAt?: number;
  /**
   * 逐条的「已经成功发出去」记录：键见 `reseedItemKey`（infoHash 小写，没记 hash 的退到标题），
   * 值是那一刻的时间戳。
   *
   * 为什么必须做到**逐条**：v0.65.7 之前只有上面那个整体标记，而发送那一圈是「一颗抛错就跳出整批」，
   * 于是一颗链接失效 / 站点接口报错的种子会把排在它后面的每一条永远挡住 —— 每分钟从同一颗重开，
   * 界面上永远是「下载器中未找到」（他 2026-10-10 那一条 yemapt 就是这个形状）。
   */
  othersSent?: Record<string, number>;
  /**
   * 每条因为「记为已发出、5 分钟后下载器里还查不到」被放开重发的次数。
   * 键同 `othersSent`。封顶同基准（`AUTO_RESEED_BASE_SEND_FAIL_MAX`）—— 到顶就留着
   * 「下载器中未找到」，不再每 5 分钟跟一次：那种情况多半是他自己在下载器里删了这条。
   */
  othersResent?: Record<string, number>;
  /** 上一次后台跑这一条的时刻（只为排查，判据不看它） */
  lastRunAt?: number;
  /**
   * 上一次走到「辅种完成」那一档（`stage === "done"`）的时刻，列表里「完成时间」那一列读它。
   * 离开那一档就清掉 —— 挂着旧时间却显示「辅种中」比空着更误导。
   */
  completedAt?: number;
  /** 上一次弹通知时「没辅种成功」的条数：条数没再变多就不重复轰炸 */
  notifiedWrong?: number;
  /**
   * 上一次因为「基准那份不在任务目录里」而弹通知的时刻。一条任务只弹一次 ——
   * 这一种卡住不会自己解开（要人挑处置），每分钟弹一次只是把通知栏刷满。
   */
  notifiedPathMismatch?: number;
  /**
   * 「基准已交给下载器、开始下全量」那条通知弹过的时刻。
   * 没这一项 = 还没弹过。基准那次发送没落地、被放开重发时清掉（见 `planAutoReseed`），
   * 于是重发成功会再弹一次 —— 那是真的又发生了一回，不是重复轰炸。
   */
  notifiedBaseStarted?: number;
  /** 「基准下到一半（带预计剩余时间）」那条通知弹过的时刻：一条任务只弹一次 */
  notifiedHalfway?: number;
  /** 「基准下完、辅种那几条已推给下载器」那条通知弹过的时刻：一条任务只弹一次 */
  notifiedBaseDone?: number;
  /**
   * 上一轮看到的「基准那条已下字节」（下载器报的 `totalDownloaded`）。
   * 判「下载停滞」要看的是**字节有没有变**，不是界面那个整数百分比：1.8 GiB 的种子下到 0.5%
   * 界面上还是写 0%，可它明明在动 —— 拿百分比判会把慢种报成卡死。
   */
  baseBytes?: number;
  /** 最后一次看到 `baseBytes` 变了的时刻（第一次看到它也算）。「卡了多久」从这一条算 */
  baseBytesAt?: number;
  /**
   * 「基准长时间没有进展」那条通知弹过的时刻。字节重新动了就清掉（见 `planAutoReseed`）——
   * 那种「动一阵、又停 15 分钟」的反复是新的故障，不该被第一条挡住。
   */
  notifiedBaseStall?: number;
  /** 后台折出来的进度阶段。界面上那一列在没人手动回查时读它，否则后台都在暂停种子了、页面还写「未回查」 */
  stage?: TReseedStage;
}

/**
 * 换基准时欠下的那件事：把**旧基准**从下载器里删掉（只删任务记录，数据文件留着）。
 *
 * 由设置页的「设为基准」在立刻删除没成功时写下，后台自动辅种每分钟那一轮替它收尾：
 * 等新基准确认进了下载器且状态正常（没报错 / 文件没缺）之后，按同一个判据
 * （`shared/rebaseOldBase.ts` 的 `decideOldBaseRemoval`）重试删除，删掉（或确认不用再删）
 * 就把这一项清掉。它存在的时候，后台也不把旧基准当异常条目去暂停 / 计数。
 *
 * 没写这一块 = 没有欠账；老任务本来就没有。
 */
export interface IKeepUploadTaskPendingOldBase {
  /** 旧基准那一条的 infoHash（小写） */
  hash: string;
  /** 旧基准标题（只给人看：日志里点得出是哪一条） */
  title?: string;
  /** 欠下这条待办的时刻 */
  at: number;
  /** 后台代删已经失败过几次（到上限就放弃，免得每分钟撞一次） */
  tries?: number;
}

/**
 * 「正在换基准：把这一条换到第一位」的过渡标记（v0.139.4）。
 *
 * 为什么要有它：`setAsBaseTorrent` 改成「先发送、发成功才把新顺序落盘」之后（v0.139.3，
 * 目的是发送失败时列表还能原样重试），从点击到落盘之间隔着一整段发送时间（回站点取 .torrent
 * → 交给下载器）。这段时间里**存储里的 `items[0]` 还是旧基准**，而新基准已经进了下载器并开始
 * 校验 / 下载 —— 后台那一轮若拿着旧顺序去看，它就是个「在下载、却不在第一位」的辅种条目，
 * 正撞上「辅种条目在下载 = 数据不对 = 立刻暂停」那条老规则，于是刚换上去的新基准被暂停了
 * （用户 2027-01-02 截图：新基准停在 28.7% 的校验进度上显示「已停止」）。
 *
 * 所以页面在发之前先写下「这次要换到的是哪一条」，落盘或失败后再清掉；标记有效期间：
 * - 页面与后台都把它当成基准来判（「基准在下载/校验是进度不是故障」，不暂停）；
 * - 后台这一轮不为这条任务做任何自动动作（不补发、不暂停、不替它删旧基准），避免和用户
 *   手上这一下抢；
 * - 带 `at` 是为了页面中途关掉 / 崩掉时标记会自己过期（`REBASE_TO_TTL_MS`），不会把任务永久锁住。
 */
export interface IKeepUploadTaskRebaseTo {
  /** 换上去那一条的 infoHash（小写） */
  hash: string;
  /** 只给人看：日志里点得出是哪一条 */
  title?: string;
  /** 标记写下的时刻 */
  at: number;
}

/**
 * 最近一次「拿下载器那边的状态和任务对账」的结论，连时刻一起存。
 *
 * 为什么必须落盘（v0.68.1）：这一份原先只存在页面组件的一个 `ref` 里，换一页 / 重加载设置页就没了，
 * 于是明明五分钟前刚查过、还把某条停了，界面上又写回「未回查」（他 2026-10-10 报的就是这个）。
 * `at` 是**这条结论自己的**时刻，界面上那句「查于 N 分钟前」读它 —— 不能用 `autoState.lastRunAt`，
 * 那个是「后台上次跑过这一条」，开了自动辅种的任务每分钟都在推进度，跟查没查到不是一回事。
 *
 * 页面手动点「回查」、发送后 18 秒那次延迟查、以及后台每分钟那一轮，写的都是这一块，
 * 谁最后查谁覆盖（不再有两份结论在界面上比时间）。
 */
export interface IKeepUploadTaskVerify {
  /** infoHash（小写）→ 那一条的结论 */
  statuses: Record<string, IReseedItemStatus>;
  at: number;
}

/**
 * 辅种任务
 */
export interface IKeepUploadTask {
  id: TKeepUploadTaskKey; // 任务id
  time: number; // 创建时间
  title: string; // 任务标题（第一个种子的标题）
  /** 副标题：任务标题那一行下面显示的第二个标题，跟搜索结果那列同一个形状。旧任务没有这一项 */
  subTitle?: string;
  size: number; // 种子大小
  downloadOptions: IKeepUploadTaskDownloadOptions; // 下载选项
  items: IKeepUploadTaskItem[]; // 种子列表
  /** 有这一项 = 基准种子是下载器里已有的那条，不在 items 里 */
  baseLocal?: IKeepUploadTaskLocalBase;
  /**
   * 「自动辅种」开关（建任务那个弹窗里，默认开）。
   *
   * **判据写的是 `=== true` 而不是「不等于 false」**：旧任务没有这一项，
   * 按后者读会让所有存量任务在某天升级之后突然开始自动往下载器发种子 —— 那是替用户做主。
   */
  autoReseed?: boolean;
  /** 自动辅种走到哪一步了，见 `IKeepUploadTaskAutoState` */
  autoState?: IKeepUploadTaskAutoState;
  /** 换基准发送期间的过渡标记（换上去的那一条），见 `IKeepUploadTaskRebaseTo` */
  rebaseTo?: IKeepUploadTaskRebaseTo;
  /** 「换基准时旧基准还没删掉」的待办（后台下一轮替它收尾），见 `IKeepUploadTaskPendingOldBase` */
  pendingOldBase?: IKeepUploadTaskPendingOldBase;
  /** 最近一次对账查到的结论，见 `IKeepUploadTaskVerify`。没查过就没这一项，界面上写「未回查」 */
  verify?: IKeepUploadTaskVerify;
}

/**
 * 辅种任务存储结构
 */
export type TKeepUploadTaskStorageSchema = Record<TKeepUploadTaskKey, IKeepUploadTask>;
