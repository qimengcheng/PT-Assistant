<script setup lang="ts">
import { computed, h, onMounted, onUnmounted, ref, useTemplateRef, watch } from "vue";
import { useI18n } from "vue-i18n";
import { debounce } from "es-toolkit";
import { type TableColumnsType, type TablePaginationConfig, type TableSorterResult } from "@zboson/ui";
import {
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  ExclamationCircleOutlined,
  LinkOutlined,
  NumberOutlined,
  QuestionCircleOutlined,
  ScanOutlined,
  SearchOutlined,
  SyncOutlined,
} from "@zboson/icons";

import type { CTorrent } from "@ptd/downloader";
import type { TSiteID } from "@ptd/site";
import type { IKeepUploadTask, IKeepUploadTaskItem, TKeepUploadTaskKey } from "@/shared/types.ts";
import { sendMessage } from "@/messages.ts";
import { formatDate, sizeText } from "@/options/utils.ts";
import { useTableBehavior } from "@/options/directives/useTableBehavior.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { useMetadataStore } from "@/options/stores/metadata.ts";

import HoverTip from "@/options/components/HoverTip.vue";
import SiteFavicon from "@/options/components/SiteFavicon/Index.vue";
import KeepUploadUsageDialog from "@/options/components/KeepUploadUsageDialog.vue";
import ReseedScanDialog from "@/options/views/Overview/MyClient/ReseedScanDialog.vue";
import type { IReseedScanScope } from "@/options/views/Overview/MyClient/reseedCandidateView.ts";
import { useConfirmDanger } from "@/options/components/useConfirmDanger.ts";

import DeleteTaskConfirm from "./DeleteTaskConfirm.vue";
import MoveTaskPathDialog from "./MoveTaskPathDialog.vue";
import { buildReseedAddTorrentOptions } from "./autoReseed.ts";
import { reseedScanSeedOfTask } from "@/shared/reseedScanPlan.ts";
import { decideOldBaseRemoval, isRebaseInFlight, rebaseTargetHash } from "@/shared/rebaseOldBase.ts";
import { ignoresRemoveData, planReseedCopyRemoval } from "@/shared/reseedCopyRemoval.ts";
import { decidePromoteItemToBase, type TPromoteBaseBlock } from "@/shared/reseedPromoteBase.ts";
import {
  detectBasePathMismatch,
  isCategorySavePath,
  refreshBaseLocalPaths,
  type IClientCategory,
} from "@/shared/reseedPath.ts";
import { pickLivePath, pickMoveBaseHash, type TMoveTargetVerdict } from "@/shared/reseedMoveTarget.ts";
import {
  categoryKindChoices,
  filterKeepUploadTasks,
  reseedStageChoices,
  type TSiteCategoryMapOf,
  type TStageOf,
} from "@/shared/keepUploadTaskFilter.ts";
import { categoryKindLabelKey, type TCategoryKind } from "@/shared/category.ts";
import { watchReseedNotice } from "@/shared/reseedPresence.ts";
import { loadCategoryTable } from "@/options/utils/categoryPaths.ts";
import { relocateTaskBase } from "@/options/utils/reseedMove.ts";
import {
  baseAlreadySent,
  judgeReseedTorrent,
  linkItemToTorrent,
  nothingLeftToReseed,
  reseedStage,
  shouldPauseReseed,
  summarizeReseed,
  type IReseedItemStatus,
  type TReseedStage,
  type TReseedVerdict,
} from "./seedVerify.ts";

const { t } = useI18n();
const runtimeStore = useRuntimeStore();
const metadataStore = useMetadataStore();

const tasks = ref<IKeepUploadTask[]>([]);
// 表格 row-key 为 id，因此选中项保存的是任务ID（TKeepUploadTaskKey）而非任务对象
const selectedTasks = ref<TKeepUploadTaskKey[]>([]);
const loading = ref(false);
const showUsageDialog = ref(false);
const pagePanel = useTemplateRef<HTMLDivElement>("pagePanel");

/**
 * 正在发送的那一颗：任务 id → 哪一路。
 * 发送是页内手写的 sendMessage("downloadTorrent")，一条要等后台下载 + add 完才回来（几秒），
 * 期间界面原先什么都不动 —— 他 2026-10-09 报「点了没反应，过了几秒才提示发送成功，会以为功能失效」。
 * 记到「哪一路」是为了只让被点的那颗转圈，同时把同任务其它发送键暂时按住（三路发的集合有重叠）。
 */
type TSendKind = "base" | "other" | "all" | `one:${number}`;
const sending = ref<Record<string, TSendKind | undefined>>({});
const sendingOf = (id: string) => sending.value[id];

/**
 * 「查其他站点有没有这条」：把这一行的内容拿去**逐个站点真查一遍**
 * （用户 2026-10-28：「在这个界面增加针对单个辅助任务的其他网站是否有这个种子的查询」）。
 *
 * 面板复用「我的下载器」那一屏那一张，不另做：结论落在同一张 IndexedDB 表、同一个内容键上，
 * 两处各查各的就是对同一批站点打两遍请求。建任务那一半在这里不画（`queryOnly`）—— 一键辅种
 * 的入口留在那一屏，这一行只回答「那个站上到底有没有」。
 *
 * 点下去先问一次 offscreen 再开面板（`resolveReseedScanTarget`）：任务里存的标题与大小是**站点
 * 列表页报的那一份**（约数大小 + 发布名），与下载器里的种子名/真字节对不上号；界面自己折内容键
 * 会给同一颗种子造出第二个键，于是与那一屏查过的结论互不复用、且永远到不了「确有这条」那一档。
 * 判据与后果都写在 `reseedScanTargetOfSeed` 头上。
 */
const scanDialog = ref(false);
const scanScopes = ref<IReseedScanScope[]>([]);
const scanDownloaderIds = ref<string[]>([]);
const scanResolved = ref(true);
/** 正在解析的那一条（任务 id）：被点那颗转圈、其余行按住，与上面 `sending` 那一族同一写法 */
const scanningId = ref<string>("");

/** 查的目标站：已添加且没标离线 —— 与「我的下载器」那一屏同一份口径，两处不许各筛一套 */
const scanUsableSites = computed(() =>
  Object.keys(metadataStore.sites).filter((siteId) => metadataStore.sites[siteId]?.isOffline !== true),
);

async function openReseedScan(task: IKeepUploadTask) {
  if (scanningId.value || scanDialog.value) return;
  const seed = reseedScanSeedOfTask(task);
  // 标题折不出搜索词（空 / 全是噪声词）：发出去只会得到一个假的「没搜到相符条目」
  if (!seed) {
    runtimeStore.showSnakebar(t("KeepUploadTask.reseedScan.noName"), { color: "warning" });
    return;
  }
  if (scanUsableSites.value.length === 0) {
    runtimeStore.showSnakebar(t("MyClient.reseedScan.noSite"), { color: "warning" });
    return;
  }

  // 任务自己那台排最前，其余启用的兜上：基准那份一般在它发过去的那台里，但换过下载器、
  // 或基准是从别台挑来的那些，只有全查一遍才对得回本地那一份。多给的那几台只多建一次
  // 30 分钟的索引缓存，不影响结论（比对是按内容键找的）。
  const downloaderIds = [
    ...new Set([task.downloadOptions.downloaderId, ...metadataStore.getEnabledDownloaders.map((item) => item.id)]),
  ];

  scanningId.value = task.id;
  try {
    const resolvedTarget = await sendMessage("resolveReseedScanTarget", { seed, downloaderIds });
    scanScopes.value = [
      {
        key: task.id,
        // 只有一档时那排按钮整块不画（面板自己判），这一句只是把类型摆全
        label: resolvedTarget.target.name,
        targets: [{ ...resolvedTarget.target, memberKeys: [resolvedTarget.target.contentKey] }],
      },
    ];
    scanDownloaderIds.value = downloaderIds;
    scanResolved.value = resolvedTarget.resolved;
    scanDialog.value = true;
  } catch (error) {
    runtimeStore.showSnakebar(
      `${t("KeepUploadTask.reseedScan.resolveFailed")}：${error instanceof Error ? error.message : String(error)}`,
      { color: "error" },
    );
  } finally {
    scanningId.value = "";
  }
}

const {
  sortOrderOf,
  pagination: fittedPagination,
  handleTableChange,
} = useTableBehavior("KeepUploadTask", {
  // 持久化档缺失或非法（Vuetify 遗留的 -1/0）时的兜底。这一页开了 autoFit，
  // 所以「他挑过一档没有」不再从这一档里猜，而由页内那份 sessionSize 给（用户 2026-10-18）
  defaultPageSize: 25,
  size: "small",
  // 一页放得下就不出分页条（用户 2026-10-07 的全站口径）
  totalRows: () => visibleTasks.value.length,
  // 每页条数按面板实高算（用户 2026-10-08：「既不能出现滚动条又要把页面铺满」）
  autoFit: { container: () => pagePanel.value, rows: () => visibleTasks.value },
});

/**
 * 名称搜索 + 分类筛选 + 状态筛选（用户 2026-10-19：「这个界面要支持名称搜索和分类筛选」、
 * 随后「还要支持状态的筛选」）。
 * 判据本体在 `@/shared/keepUploadTaskFilter.ts`（能被 Node 断言），这里只做取数与接线。
 */
const searchWord = ref("");
/** 空串 = 不按分类筛。用空串而不是 null 是因为 `a-select` 的清除态给的就是空 */
const categoryFilter = ref<TCategoryKind | "">("");
const stageFilter = ref<TReseedStage | "">("");

/**
 * 站点 → 该站的用户覆盖表（设置页「其他设置 → 分类映射」那一栏）。
 * 派生成 computed，不在挂载钩子里命令式读 —— 那是异步水合的 store，首屏会静默空（AGENTS §3.4 第五条）。
 * 与搜索页「分类」那一列同一份来源，两处不许各读一套。
 */
const siteCategoryMaps = computed(() => {
  const out: Record<string, Record<string, string>> = {};
  for (const [id, cfg] of Object.entries(metadataStore.sites ?? {})) {
    const map = cfg.categoryMap;
    if (map && Object.keys(map).length) out[id] = map;
  }
  return out;
});
const siteMapOf: TSiteCategoryMapOf = (siteId) => siteCategoryMaps.value[siteId];

const kindFilter = computed<TCategoryKind | null>(() => (categoryFilter.value === "" ? null : categoryFilter.value));
const stageFilterOf = computed<TReseedStage | null>(() => (stageFilter.value === "" ? null : stageFilter.value));

/**
 * 筛选吃的档位 = 界面上「做种状态」那一格画的同一个数（`taskStage` 折出来的那一档，
 * 也是那颗「移除已完成」删的那一批）。薄薄一层 `.stage`：`taskStage` 还带着 x/y 那几个计数，
 * 筛选用不上，不许把那一份对象塞进筛选契约里。
 */
const stageOfTask: TStageOf = (task) => taskStage(task).stage;

/**
 * 只按名称筛过的那一份：两枚下拉的候选都由它算（见 `categoryKindChoices` 上那段「不能拿筛完的算」）。
 * 两枚下拉**互不缩候选**是刻意的：否则选了「辅种完成」会让「电影」那一档从另一枚里消失，
 * 人就换不回去 —— 与「选了电影就只剩电影」是同一条理由的两半。
 */
const wordMatched = computed(() =>
  filterKeepUploadTasks(tasks.value, {
    word: searchWord.value,
    kind: null,
    stage: null,
    siteMapOf,
    stageOf: stageOfTask,
  }),
);

const visibleTasks = computed(() =>
  filterKeepUploadTasks(tasks.value, {
    word: searchWord.value,
    kind: kindFilter.value,
    stage: stageFilterOf.value,
    siteMapOf,
    stageOf: stageOfTask,
  }),
);

/** 标签集合必须 computed：里面有 t()，setup 里求值一次的话切语言不重算（AGENTS §3.4） */
const categoryOptions = computed(() => [
  { value: "" as const, label: t("KeepUploadTask.filter.categoryAll") },
  ...categoryKindChoices(wordMatched.value, siteMapOf).map((kind) => ({
    value: kind,
    label: t(categoryKindLabelKey(kind)),
  })),
]);

/**
 * 状态下拉那一档的词 = 「做种状态」那一列正在用的那批键（`reseedStageLabel`），同一页不许两个说法。
 * 只有 `wrong` 那一档例外：现成那句写着「{count} 条未正常做种」，下拉里没有条数、也不该留一个
 * 空括号（v0.109.7 那句「一键辅种（）」就是这一族被界面画出来的样子），所以那一档改读条目级
 * 那句不带条数的「未正常做种」。
 */
function stageFilterLabel(stage: TReseedStage): string {
  return stage === "wrong" ? t("KeepUploadTask.recheck.state.wrong") : reseedStageLabel.value[stage];
}

const stageOptions = computed(() => [
  { value: "" as const, label: t("KeepUploadTask.filter.stageAll") },
  ...reseedStageChoices(wordMatched.value, stageOfTask).map((stage) => ({
    value: stage,
    label: stageFilterLabel(stage),
  })),
]);

/**
 * 分页在这页是受控的：筛选一变就要回到第 1 页。
 * 原先不控 `current`，改了筛选会停在「第 3 页」那个位置上，而筛完只剩几条时那一页是空的 ——
 * 表现就是「搜完什么也没有」，其实数据在上一页（全站那条口径见 AGENTS §3.4 的分页那两行）。
 */
const tablePage = ref(1);
const pagination = computed<TablePaginationConfig | false>(() =>
  fittedPagination.value === false ? false : { ...fittedPagination.value, current: tablePage.value },
);

function onTableChange(page: TablePaginationConfig, filters: unknown, sorter: TableSorterResult | TableSorterResult[]) {
  if (typeof page?.current === "number") tablePage.value = page.current;
  handleTableChange(page, filters, sorter);
}

watch([searchWord, categoryFilter, stageFilter], () => {
  tablePage.value = 1;
});

/** 没存过排序时整条 sortOrder 都不带：显式给 null 会被 antd 判成受控，点了不排 */
function persistedSort(key: string) {
  const order = sortOrderOf(key);
  return order ? { sortOrder: order } : {};
}

// computed：表头有 t()，setup 里一次性求值的话切语言不会重算
const columns = computed<TableColumnsType<ITaskRow>>(() => [
  { title: t("KeepUploadTask.table.site"), key: "site", align: "center", width: 72 },
  { title: t("KeepUploadTask.table.title"), key: "title", align: "left", ellipsis: true },
  { title: t("KeepUploadTask.table.savePath"), key: "savePath", align: "left", width: 220 },
  {
    title: t("KeepUploadTask.recheck.col"),
    key: "seedState",
    align: "center",
    // 150 是按这一列最长的那句量的：「基准下载中 100%」+ 下面那行「1 条未正常做种」
    width: 150,
    // 排的是结论的严重度档位，不是那一格显示的文字 —— 文字带着条数，
    // 按字符串排会让「10 条在做种」排在「2 条在做种」前面。
    // 排完只动任务行，条目行跟着自己的父行走（树形数据的排序发生在顶层）。
    // 注意这里排的是**结论严重度**，而界面上显示的是**进度阶段**：两套不一样是故意的
    // （见下面 RESEED_RANK 那段），排序要的是「越该先看越靠前」，不是「走到哪一步」
    sorter: (a, b) => reseedRank(a.task) - reseedRank(b.task),
    ...persistedSort("seedState"),
  },
  {
    title: t("KeepUploadTask.table.size"),
    key: "size",
    align: "right",
    width: 110,
    sorter: (a, b) => a.task.size - b.task.size,
    ...persistedSort("size"),
  },
  {
    title: t("KeepUploadTask.table.count"),
    key: "count",
    align: "center",
    width: 80,
    sorter: (a, b) => a.task.items.length - b.task.items.length,
    ...persistedSort("count"),
  },
  {
    title: t("KeepUploadTask.table.time"),
    key: "time",
    align: "center",
    width: 170,
    sorter: (a, b) => a.task.time - b.task.time,
    ...persistedSort("time"),
  },
  {
    // 「完成时间」= 这一条走到「辅种完成」（其余每条都在做种/停着、且没有认不出的）那一档的时刻，
    // 由后台每分钟那一轮写进 `autoState.completedAt`。没走到就是 "-"。
    // 边界要说清：**没开「自动辅种」的任务这一列永远是 "-"** —— 那一档只有后台在算，
    // 页面上手动「回查」不写时间（它拿的是同一份判据，但没有每一轮的时刻可记）。
    title: t("KeepUploadTask.table.completedAt"),
    key: "completedAt",
    align: "center",
    width: 170,
    // 没完成的那些没有这一项，按 0 参与比较会混进「最早完成」那一头，所以缺值一律排到已完成的
    // 后面（升序降序都如此）；两条都没完成时返回 0，不返回 Infinity-Infinity（那是 NaN，比较器不许）
    sorter: (a, b) => {
      const x = a.task.autoState?.completedAt;
      const y = b.task.autoState?.completedAt;
      if (x === undefined) return y === undefined ? 0 : 1;
      if (y === undefined) return -1;
      return x - y;
    },
    ...persistedSort("completedAt"),
  },
  {
    title: t("common.action"),
    key: "action",
    align: "center",
    // 164 是量出来的，不是估的（台架 ?bench-taskexpand，真 DOM、改后那份 6 颗键）：
    // 这一格最宽的是**父行**那 6 颗图标键的自然宽 = 144（每颗 24，v0.127 那版 5 颗量的 120 一字不差
    // 地对上「一颗 24」），加左右内衬 8+8 是 160，再留 4px 给亚像素取整。
    // 少给那 4px 会当场把内容顶出格子：实测 152 那一档 `td.scrollWidth − clientWidth` 还剩 1px，
    // 而 140（v0.127 那一版刚好够 5 颗）溢 13px。居中对齐 + `.ant-table-content` 是 overflow:auto，
    // 伸出去的那截直接把它撑成横向滚动条（v0.61.1 那次事故就是「↑」伸出去 21px）。
    // 条目行那三颗只有 72px，不参与这一档。
    width: 164,
  },
]);

/**
 * 表格行：任务行，加上它展开出来的条目行。两种行**共用同一批列**。
 *
 * 原先条目是 `#expandedRowRender` 里一个自由布局的 `<ul>` —— 那块内容不在 `<table>` 里，
 * 列宽对不上，标题跑到中间、状态和按钮挤出「操作」列外（他 2026-10-09：「展开之后内容也要在
 * 标题所在的列，现在完全乱的」）。改成 rc-table 的树形数据（`children`）后，子行由同一次
 * flatten 渲染、和父行同一张 `<table>` 的同一批 `<col>`，对齐是结构给的，不靠抄宽度。
 */
type TTaskItem = IKeepUploadTask["items"][number];

interface IItemRow {
  id: string;
  kind: "item";
  task: IKeepUploadTask;
  item: TTaskItem;
  index: number;
}

interface ITaskRow {
  id: TKeepUploadTaskKey;
  kind: "task";
  task: IKeepUploadTask;
  children: IItemRow[];
}

type TTableRow = ITaskRow | IItemRow;

/**
 * 每次重新映射出新行对象，**不把 `children` 写回任务本身**：那些对象是要经
 * `updateKeepUploadTask` 落进 IDB 的，塞进去就是往用户数据里多存一份派生字段。
 * 所以模板里取任务一律走 `record.task`（条目行也带 `.task`，两种行同一个写法）。
 *
 * 数据源是 `visibleTasks`（筛过的那一份），不是 `tasks` —— 「做种状态」那一列的排序发生在
 * 顶层行上，而分页/实测容量吃的也是这一份（见 `totalRows` / `autoFit.rows`）。
 */
const tableRows = computed<ITaskRow[]>(() =>
  visibleTasks.value.map((task) => ({
    id: task.id,
    kind: "task" as const,
    task,
    children: task.items.map((item, index) => ({
      id: `${String(task.id)}#${index}`,
      kind: "item" as const,
      task,
      item,
      index,
    })),
  })),
);

/**
 * 条目行不给复选框：批量删除删的是任务，勾选一条子种子没有对应动作。
 * `display: none` 只藏住了那颗框，**挡不住表头全选** —— rc-table 的全选吃的是 flattenData，
 * 树形数据连子行一起收，子行 key 会照样进 selectedTasks，批量删除就变成拿条目 key 去删任务
 * （台架 .tmp-build/bench-antd17 实测：不加 disabled 时全选得到 5 个 key，加了只剩 2 个任务 key）。
 */
const rowCheckboxProps = (row: TTableRow) =>
  row.kind === "item" ? { disabled: true, style: { display: "none" } } : {};

// —— 两种行共用的取值：条目行取自己那条，任务行取任务本身 ——
const rowTitle = (row: TTableRow) => (row.kind === "item" ? row.item.title : row.task.title);
const rowSubTitle = (row: TTableRow) => (row.kind === "item" ? row.item.subTitle : row.task.subTitle);
const rowLink = (row: TTableRow) => (row.kind === "item" ? row.item.link : row.task.items[0]?.link);
/**
 * 「站点」那一列在任务行上取的是**基准那一条**的站。
 *
 * 基准取自条目列表那种任务里基准就是 `items[0]`（`sendTorrentsToDownloader` 与后台发送闸都按
 * 这一条认基准，`setAsBaseTorrent` 换基准时也是先把它挪到第一位），所以取第一条就是取基准。
 *
 * `baseLocal`（基准取自下载器）那种任务的基准**不在这份列表里**，原先只能退回 `items[0]` ——
 * 于是「把某一条待辅条目提成新基准」之后，那一列照旧是换之前显示的那一站，读起来就是
 * 「图标还是老基准的站」（用户 2026-11-01）。提成去那一条自己带着 `site`，判据把它写进
 * `baseLocal.site`，这里优先读它；建任务那一路挑的是下载器里已有的一条，它挂的站要靠
 * tracker 反解、可能空也可能多个，**不猜**，所以那一路没有这一项，退回原读法（与改前一字不差）。
 */
const rowSiteId = (row: TTableRow) =>
  row.kind === "item" ? row.item.site : (row.task.baseLocal?.site ?? row.task.items[0]?.site);
const rowSize = (row: TTableRow) => (row.kind === "item" ? row.item.size : row.task.size);

/**
 * 「站点」那一列只有图标、没有名字（全站唯一一处这么摆的：别的列表名字就写在图标旁边），
 * 所以悬停要说清是哪一站 —— 同一份内容挂在几个站上，认图标认不出来（用户 2026-10-20）。
 * 取数走那份共享的 `siteNameMap`，与「我的下载器」「可辅种扫描」那几处同一个来源。
 */
const siteNameOf = (siteId?: TSiteID) => (siteId ? (metadataStore.siteNameMap?.[siteId] ?? siteId) : "");

/** 保存路径那一列第一行：列头已经写着「保存路径」，所以这里不再重复那个前缀 */
function savePathLine(record: IKeepUploadTask) {
  const path = record.downloadOptions?.savePath;
  return `${record.downloadOptions?.clientName ?? "-"} -> ${path || t("KeepUploadTask.defaultPath")}`;
}

function baseLocalLine(record: IKeepUploadTask) {
  return `${t("KeepUploadTask.baseLocal")}${record.baseLocal?.name ?? ""}`;
}

/**
 * 这一条任务的「基准那份数据在哪」和「这一批要挂到哪」对不对得上。
 * 判不出的几种情况（任务目录为空 / 带占位符 / 基准没记路径 / 分类翻不出目录）一律不提示，
 * 见 `shared/reseedPath.ts`。
 *
 * 读的是任务上记的那份 `baseLocal.savePath`，它会在每次「回查」时被下载器报的实路径刷新
 * （见 `recheckSeeding` 与 `watchBaseMoveLanded` 那两处）—— 所以手动搬过文件的人点一次回查，
 * 这条提示就会自己消失；点过「把本地文件移到任务目录」的那几条不用点，页面会自己盯到它落地。
 *
 * ⚠️ 但基准那条**已经不在下载器里**时那句「自己消失」不成立：没有东西会再报它的路径，
 * 那份快照就是终值。所以那一格改口说「无法核对目录」（`baseLocal.missingInClient`），
 * 而这道闸本身不动 —— 一个认不出基准在哪的批次推下去就是 0% 卡住，拦住是对的。
 */
function basePathMismatchOf(task: IKeepUploadTask) {
  return task.baseLocal
    ? detectBasePathMismatch({
        basePath: task.baseLocal.savePath,
        taskPath: task.downloadOptions?.savePath,
        categories: categoryTables.value[task.downloadOptions?.downloaderId ?? ""],
      })
    : null;
}

/**
 * 按下载器存着的分类表。任务那一栏的保存路径可以写成 `category:电影`（分类而不是目录），
 * 不先翻成目录就会报一条判不出来的假警告，而那颗「移到任务目录」会把分类名当路径发出去、
 * 被下载器拒成 409（用户 2026-10-11 在辅种检测那一屏报的，这一屏是同一个洞）。
 * 只有真用到分类写法的任务才会去取，取到之前那一格按「判不出」走。
 */
const categoryTables = ref<Record<string, Record<string, IClientCategory> | null>>({});

watch(
  () => tasks.value.filter((task) => isCategorySavePath(task.downloadOptions?.savePath)),
  (tasks) => {
    for (const task of tasks) {
      const id = task.downloadOptions?.downloaderId ?? "";
      if (!id || id in categoryTables.value) continue;
      void loadCategoryTable(id).then((table) => {
        categoryTables.value = { ...categoryTables.value, [id]: table };
      });
    }
  },
  { immediate: true, deep: true },
);

/** 正在往任务目录搬的那几条任务（只影响提示措辞，不是发送闸门） */
const movingBase = ref<Record<string, boolean>>({});

/** 那一格只放得下一句「目录不一致」，两条完整路径写在悬停说明里 */
function pathMismatchTip(task: IKeepUploadTask): string {
  const mismatch = basePathMismatchOf(task);
  if (!mismatch) return "";
  return t("KeepUploadTask.pathMismatch.tip", { taskPath: mismatch.taskPath, basePath: mismatch.basePath });
}

/** 处置一：把任务的保存路径改成基准那份实际所在的目录（不碰盘上的东西） */
async function useLocalBasePath(task: IKeepUploadTask) {
  const mismatch = basePathMismatchOf(task);
  if (!mismatch) return;

  task.downloadOptions.savePath = mismatch.basePath;
  delete task.baseLocal?.moveToTaskPath;
  try {
    await sendMessage("updateKeepUploadTask", task);
    runtimeStore.showSnakebar(t("KeepUploadTask.updateSuccess"), { color: "success" });
  } catch (e) {
    runtimeStore.showSnakebar(t("KeepUploadTask.updateError"), { color: "error" });
  }
}

/**
 * 处置二：让下载器把基准那份数据搬到任务目录；搬完之前发送那道闸不会放行。
 *
 * ⚠️ 一起搬的不止基准：同一份内容在下载器里往往是好几条种子（每站一条，共用盘上同一个文件夹），
 * 只搬基准那一条会把那个文件夹从其余那几条脚下抽走 —— 用户 2026-10-14 报的「今天重新打开
 * qbittorrent 这些种子就因为找不到文件报错了」就是这个。哪些算相关、基准为什么必须先发、
 * `moved === false` 是"没能力"而不是"搬输了"，三条都收在
 * `@/options/utils/reseedMove.ts` 的 `relocateTaskBase`（新入口那颗键共用同一份）。
 */
async function moveLocalBaseToTaskPath(task: IKeepUploadTask) {
  const mismatch = basePathMismatchOf(task);
  const hash = task.baseLocal?.hash;
  if (!mismatch || !hash || movingBase.value[task.id]) return;

  movingBase.value[task.id] = true;
  try {
    const outcome = await relocateTaskBase({
      downloaderId: task.downloadOptions.downloaderId,
      baseHash: hash,
      oldPath: mismatch.basePath,
      newPath: mismatch.taskPath,
      itemHashes: task.items.map((item) => item.hash),
    });
    if (outcome.kind === "unsupported") {
      runtimeStore.showSnakebar(t("KeepUploadTask.pathMismatch.unsupported"), { color: "warning" });
      return;
    }

    task.baseLocal!.moveToTaskPath = true;
    await sendMessage("updateKeepUploadTask", task).catch(() => {});
    runtimeStore.showSnakebar(
      // 三条措辞按"带上了几条、其中几条不是这条任务的"分档，写全 literal 键好让防线③ 查得到
      outcome.cohort.hashes.length === 1
        ? t("KeepUploadTask.pathMismatch.moveSent")
        : outcome.cohort.outsideTaskCount > 0
          ? t("KeepUploadTask.pathMismatch.moveSentAll", {
              n: outcome.cohort.hashes.length,
              extra: outcome.cohort.outsideTaskCount,
            })
          : t("KeepUploadTask.pathMismatch.moveSentCohort", { n: outcome.cohort.hashes.length }),
      { color: "success" },
    );
    if (outcome.failed > 0) {
      runtimeStore.showSnakebar(t("KeepUploadTask.pathMismatch.moveCohortPartial", { n: outcome.failed }), {
        color: "warning",
        timeout: 12,
      });
    }
    // 盯到它落地，落地那一刻当场接着发（见 MOVE_WATCH_DELAYS_MS 那一段）。
    // 这一趟催轮是顺手的：数据没挪动时后台仍然判得出「还是不一致」，不会替用户把闸放开。
    watchBaseMoveLanded(task.id);
    await advanceAutoReseed();
  } catch (e) {
    showRelocateFailure(e);
  } finally {
    movingBase.value[task.id] = false;
  }
}

/** 搬运请求本身出错（不是「这台没能力」那一档）：两颗键共用同一句，失败原因要原样带出来 */
function showRelocateFailure(e: unknown) {
  runtimeStore.showSnakebar(
    t("KeepUploadTask.pathMismatch.moveFailed", { reason: e instanceof Error ? e.message : String(e) }),
    { color: "error" },
  );
}

/** 弹窗里要摆的「此刻在哪个目录」由点键那一刻现查，所以那一趟的取数结果先存在这一格 */
const moveTargetTask = ref<IKeepUploadTask | null>(null);
const moveCurrentPath = ref("");
const moveDialog = ref(false);
/** 正在现查目录的那一条（这颗键点下去到弹窗出现之间要转圈） */
const probingPath = ref<TKeepUploadTaskKey | null>(null);

/**
 * 新入口的开门：确认「要挪哪一条」和「它此刻在哪个目录」都拿得到，才开那个弹窗。
 *
 * 不开空壳弹窗：那一行「现在在：?」的弹窗比不点更让人困惑。三档挡在门外各给一句不同的话 ——
 * 「这条任务没记基准的 infoHash」「这一条已经不在下载器里」「那台现在连不上」。
 * 后两句**必须是两句**：「查不了」不等于「没有」，把它们并成一句就是把一次网络故障报成
 * 用户把种子删了（本仓在这条上栽过不止一次，见 `pickLivePath` 的注释）。
 */
async function openMovePathDialog(task: IKeepUploadTask) {
  if (probingPath.value) return;

  const base = pickMoveBaseHash(task);
  if ("block" in base) {
    runtimeStore.showSnakebar(t("KeepUploadTask.movePath.noHash"), { color: "warning" });
    return;
  }

  probingPath.value = task.id;
  try {
    const torrents = await sendMessage("getClientTorrents", task.downloadOptions.downloaderId);
    const live = pickLivePath(torrents, base.hash);
    if ("block" in live) {
      runtimeStore.showSnakebar(t("KeepUploadTask.movePath.notFound"), { color: "warning" });
      return;
    }
    moveTargetTask.value = task;
    moveCurrentPath.value = live.path;
    moveDialog.value = true;
  } catch {
    runtimeStore.showSnakebar(t("KeepUploadTask.movePath.unreachable"), { color: "error" });
  } finally {
    probingPath.value = null;
  }
}

/**
 * 新入口：把这条任务的那份数据搬到**人自己填的**目录，并把任务的「保存路径」一起改成它。
 *
 * 「记录跟着改」不只是他选的一种语义，它还是这一族**能复用既有盯梢**的前提：搬完之后
 * `downloadOptions.savePath` 就等于他填的那一份，所以那句「正在把本地那份移到任务目录」
 * 在这里恰好为真，不需要另造一套「正在搬」的措辞和第二条落地判据 —— 落地与否仍然只有
 * `refreshBaseLocalPaths` 那一条（两条判据迟早互相打脸，见 v0.93.1 那一轮）。
 *
 * ⚠️ 三档「什么都没改」的出口，每一档都不许顺手改记录：
 * - 这台下载器没能力搬（`moved === false`）：改了记录等于把一条本来一致的任务改成不一致，
 *   发送那道闸当场把它按住 —— 比不点这颗键更坏；
 * - 请求抛错：同上；
 * - 数据本来就在目标目录（`needRelocate` 为假）：这一趟没发任何搬运，所以**不置**
 *   `moveToTaskPath`（那位说的是「正在往任务目录搬」，没搬就不能说），只把记录改成那一串。
 *
 * 只有 `baseLocal` 型任务才置那位、才盯落地：非 `baseLocal` 型压根没有那道目录闸
 * （`basePathMismatchOf` 对它返回 null），也没有地方存那位，盯它结构上是空转。
 */
async function moveTaskToChosenPath(verdict: Extract<TMoveTargetVerdict, { kind: "ok" }>) {
  const task = moveTargetTask.value;
  if (!task) return;
  const base = pickMoveBaseHash(task);
  if ("block" in base) return;
  if (movingBase.value[task.id]) return;

  movingBase.value[task.id] = true;
  try {
    let cohortSize = 1;
    let outsideTaskCount = 0;
    let failed = 0;
    if (verdict.needRelocate) {
      const outcome = await relocateTaskBase({
        downloaderId: task.downloadOptions.downloaderId,
        baseHash: base.hash,
        // 现查那一份，不拿任务上的快照：这一趟「带走了谁」必须由当下的目录定
        oldPath: moveCurrentPath.value,
        newPath: verdict.path,
        itemHashes: task.items.map((item) => item.hash),
      });
      if (outcome.kind === "unsupported") {
        runtimeStore.showSnakebar(t("KeepUploadTask.pathMismatch.unsupported"), { color: "warning" });
        return;
      }
      cohortSize = outcome.cohort.hashes.length;
      outsideTaskCount = outcome.cohort.outsideTaskCount;
      failed = outcome.failed;
    }

    task.downloadOptions.savePath = verdict.path;
    const willWatch = verdict.needRelocate && !!task.baseLocal;
    if (willWatch) task.baseLocal!.moveToTaskPath = true;
    await sendMessage("updateKeepUploadTask", task).catch(() => {});

    runtimeStore.showSnakebar(
      // 四条措辞按「要不要挪 / 带上了几条 / 其中几条不是这条任务的」分档，
      // 写全 literal 键好让防线③ 查得到（那一族漏过一次「一键辅种（）」）
      !verdict.needRelocate
        ? t("KeepUploadTask.movePath.alreadyThere", { path: verdict.path })
        : cohortSize === 1
          ? t("KeepUploadTask.movePath.sent", { path: verdict.path })
          : outsideTaskCount > 0
            ? t("KeepUploadTask.movePath.sentAll", { n: cohortSize, extra: outsideTaskCount, path: verdict.path })
            : t("KeepUploadTask.movePath.sentCohort", { n: cohortSize, path: verdict.path }),
      { color: "success" },
    );
    if (failed > 0) {
      runtimeStore.showSnakebar(t("KeepUploadTask.movePath.partial", { n: failed, path: verdict.path }), {
        color: "warning",
        timeout: 12,
      });
    }
    if (willWatch) watchBaseMoveLanded(task.id);
    // 目录一改，原先被那道闸按住的几条就有条件发了 —— 当场催一轮，不让他等下一分钟的定时器
    await advanceAutoReseed();
  } catch (e) {
    showRelocateFailure(e);
  } finally {
    movingBase.value[task.id] = false;
  }
}

/** 页面开着时跟着后台那一分钟的节奏取一次任务，见 `refreshTasksFromStorage` */
const AUTO_REFRESH_MS = 60_000;
let autoRefreshTimer: number | undefined;
/** 后台进展通知的订阅句柄（卸载时取消） */
let stopNoticeWatch: (() => void) | undefined;

async function loadTasks() {
  loading.value = true;
  try {
    tasks.value = await sendMessage("getKeepUploadTasks", undefined);
    // 列表一到位就把「上次点过移到任务目录、界面还挂着不一致」的那几条过一遍（见那处的注释）
    void refreshPendingBaseMoves();
  } catch (e) {
    console.error("读取辅种任务列表失败：", e);
    tasks.value = [];
  } finally {
    loading.value = false;
  }
}

/**
 * 打开这一页时，把「点过那颗『把本地文件移到任务目录』、但界面上还挂着目录不一致」的那几条
 * 按下载器实时路径过一遍。
 *
 * 为什么要有这一趟：盯到落地的那几趟是**页内定时器**（`watchBaseMoveLanded`），页面关了就没有了 ——
 * 而更新扩展、换一页都会关掉这一页。那种情况下 `baseLocal.savePath` 一直停在搬之前的快照上，
 * 提示要挂到用户下一次手动点「回查做种状态」才掉（后台那一侧读的是实时路径，它其实早就继续发了，
 * 于是表现为「明明在辅种，这一行还说目录不一致」）。
 *
 * 只查一趟、不催发送、不弹提示：这一趟管的是清残留，盯梢是点了那颗键之后才要的东西。
 */
async function refreshPendingBaseMoves() {
  const pending = tasks.value.filter((task) => task.baseLocal?.moveToTaskPath);
  if (pending.length === 0) return;

  const byDownloader = new Map<string, IKeepUploadTask[]>();
  for (const task of pending) {
    const id = task.downloadOptions.downloaderId;
    const group = byDownloader.get(id) ?? [];
    group.push(task);
    byDownloader.set(id, group);
  }
  for (const [downloaderId, group] of byDownloader) {
    try {
      const torrents = await sendMessage("getClientTorrents", downloaderId);
      for (const task of refreshBaseLocalPaths(group, torrents, categoryTables.value[downloaderId])) {
        await sendMessage("updateKeepUploadTask", task).catch(() => {});
      }
    } catch {
      // 连不上就算了：这一趟不该在打开页面时报错，那一行留着原样就是实话
    }
  }
}

onMounted(() => {
  void loadTasks().then(() => {
    /**
     * 进这一页就自动回查一次（用户 2026-10-13：「进入辅种任务界面的时候自动刷新一次」）。
     *
     * 为什么不是「读一次存储」就够：`loadTasks` 拿回来的是**上一轮回查落库的结论**，
     * 那一列于是写着「未回查 / 下载器中未找到」，而种子其实早就在做种了 —— 这一页不点那颗
     * 「回查做种状态」就永远显示旧账。这与「定时轮询的那条不许翻 loading、用户主动点的那类
     * 不算」（AGENTS §3.4）是同一个取向：状态该贴着动作当场兑现，不该等人再点一下。
     *
     * 空列表不跑：`recheckSeeding` 没东西可查时那句是「没有可回查的任务」的警告，
     * 打开一张空页面被警告一句是凭空多出来的噪音。
     * `quiet` 压掉的只有「一切正常」那句总结 —— 这一趟不是用户点的，成功不必汇报，
     * 但判坏的、连不上的、认不出 hash 的那几条照原样说。
     */
    if (tasks.value.length > 0) void recheckSeeding(undefined, { quiet: true });
  });
  autoRefreshTimer = window.setInterval(refreshTasksFromStorage, AUTO_REFRESH_MS);
  /**
   * 后台每弹出一批进展，就顺手把这张表拉一次 —— 不等那个 60 秒的轮询。
   * 用户 2026-10-12 报的形状就是这一处：右上角已经弹出「全部条目均已正常做种」，
   * 列表里那几条还停在上一轮的「下载器中未找到」，最长要再等一分钟才对得上。
   * 通知与写回在同一次后台遍历里发生（`persistVerify` 在前、通知 flush 在后），所以这一刻
   * 存储里已经是新值，这一趟拉回来就是最终状态，不是又读到一份旧的。
   */
  stopNoticeWatch = watchReseedNotice(() => {
    refreshFromNotice();
  });
});

/**
 * 后台那条自动辅种每分钟把结论写回任务（`autoState`），而这一页原本只在打开时读一次 ——
 * 不刷新的话用户看到的是「未回查」，而种子其实一分钟前就被后台停了。
 *
 * 不走 `loadTasks`：那颗 `loading` 是给整张表套一层 Spin（AGENTS §3.4「轮询的表不许翻 loading」），
 * 每分钟把整页暗一下、遮罩期间还点不动，比迟一分钟看到更新更糟。
 * 回包先比一次，内容没变就不换数组引用，免得每分钟白重排一遍整张表。
 *
 * `listEpoch`：删除/清空这类**本地动作**开始时把轮次 +1，一趟在这之前发出的读取即使回来得晚，
 * 也不再拿它铺回列表 —— 否则「读到了删除前的那份、删除后才回包」会让刚删掉的那一行在界面上复活
 * （不会写回存储，但看上去就是「又自己跑出来了」）。
 */
let listEpoch = 0;

async function refreshTasksFromStorage() {
  const epoch = listEpoch;
  try {
    const next = await sendMessage("getKeepUploadTasks", undefined);
    if (epoch !== listEpoch) return;
    if (JSON.stringify(next) === JSON.stringify(tasks.value)) return;
    tasks.value = next;
  } catch {
    // 静默：这一轮没拿到就下一轮再拿，用户随时能手动刷新
  }
}

/**
 * 后台进展通知吃这一份，不吃上面那个原函数。
 *
 * 一次「重读整表 + 重画」在这张表上是**实测 140~180ms 的主线程阻塞**（台架
 * `.tmp-build/bench-taskexpand`：11 行任务、每次 `refreshTasksFromStorage` 量到 140 / 180 / 179ms）。
 * 一趟自动辅种是**逐条**推进逐条通知的（v0.90.x 那条口径），而「一键辅种」一次就能建 20 来条任务、
 * 每条 2~3 个站点条目 —— 几十条通知连着进来就是几十趟重画，连续占住主线程好几秒，
 * 界面表现为「点什么都没反应」（用户 2026-10-18 在点完一键辅种之后撞上）。
 *
 * 所以：前缘立刻跑一次（第一条进展要当场看到，那条「状态贴着动作当场兑现」的口径不动），
 * 窗口内的其余通知并成末尾一次 —— es-toolkit 的 `debounce` 默认只有尾随那一半，得显式给两缘。
 * 60 秒那一轮定时与用户主动点的刷新都仍走原函数，不经过这里。
 */
const refreshFromNotice = debounce(() => void refreshTasksFromStorage(), 1200, { edges: ["leading", "trailing"] });

/**
 * 催后台立刻跑一轮自动辅种，跑完再把这张表拉回来。
 *
 * 为什么要有这一条（用户 2026-10-12：「手动回查状态后应该立即做应该做的事，比如这时候就该发送辅种」）：
 * 回查那一圈只**读**状态、写结论、暂停判坏的几条，发送/发基准那些动作全在后台每分钟那一轮里。
 * 于是用户点完回查，界面报出「下载器中未找到」，扩展却站在原地不动 —— 最长再等一分钟。
 * 判据本身仍只有后台那一份 tick（同「辅种检测」建任务那条路），这里只是把它的**触发时刻**提前。
 *
 * 等回包是必要的：那条消息现在跑完才回，所以这一刻存储里已是新值，拉回来的不是上一轮的状态。
 * 但**等的是这一条自己的 promise，不是「回查做种状态」那颗按钮的 loading** —— 一轮要多久取决于
 * 这一批发几条种子，不该把它算进用户那一下点击的等待里，见 `recheckSeeding` 末尾那段。
 */
async function advanceAutoReseed() {
  try {
    await sendMessage("runAutoReseedTick", undefined);
  } catch {
    // 催不动就算了：后台的定时器还在，下一分钟照常自己跑，不该因为催失败打断用户这次回查
  }
  await refreshTasksFromStorage();
}

// 统一走公共实现（原先这里是本仓库第一份手写副本，现已抽到 components/useConfirmDanger.ts）
const { confirmDanger } = useConfirmDanger();

/** 确认框那一下的三种答案：取消 / 只删任务记录 / 连下载器里的副本和数据文件一起删 */
type TRemovalChoice = "cancel" | "taskOnly" | "withFiles";

/**
 * 删除辅种任务的确认框（用户 2026-11-01：「增加一个把下载器里的任务也删除、文件也删除的开关，默认关闭」）。
 *
 * 那句「删不了文件的下载器」必须在**点下去之前**说：群晖与 Aria2 的 `removeTorrent` 压根不读
 * 第二个参数（判据在 `ignoresRemoveData`），勾了也只有任务记录没了、几十 GB 照旧留在盘上。
 * 事后报等于让他以为自己已经腾出空间。
 *
 * @param downloaderIds 这些任务用到的那几台 —— 批量删除可以跨下载器，所以那一句话按「有几台不删文件」说，
 * 而不是按第一条任务的下载器说。
 */
async function confirmRemoval(text: string, downloaderIds: string[]): Promise<TRemovalChoice> {
  let withFiles = false;
  const ignoreCount = downloaderIds.filter((id) => ignoresRemoveData(metadataStore.downloaders[id]?.type)).length;
  const ok = await confirmDanger(
    h(DeleteTaskConfirm, {
      text,
      noFileDelete: ignoreCount > 0 ? t("KeepUploadTask.withData.noFileDelete", { count: ignoreCount }) : undefined,
      onPick: (on: boolean) => {
        withFiles = on;
      },
    }),
    "danger",
    t("common.remove"),
  );
  if (!ok) return "cancel";
  return withFiles ? "withFiles" : "taskOnly";
}

/**
 * 勾了那颗勾选框之后的一步：把这些任务在下载器里的副本连数据文件一起删掉，并把结果一次说全。
 *
 * **排在任务记录删除之后**是刻意的：反过来说（先删下载器、记录还留着），后台每分钟那一轮自动辅种
 * 会把它刚删掉的种子重新发回去 —— `autoReseed` 只看记录，不看盘。
 * 按下载器分组、每组只取一次列表：批量删跨三台时不许逐条重取。
 *
 * `removeData: true` 是这一整段与 `dropOldBase` 唯一不同的地方，而那一段的 `false` 是有断言钉着的
 * （`tests/shared/rebaseOldBase.test.ts`）：那一路的目的是「换掉一条基准、数据留着给其余副本」，
 * 这一路的目的是「这份内容我不要了」。两档不许并成一套参数。
 */
async function removeClientCopies(targets: IKeepUploadTask[]): Promise<void> {
  const byDownloader = new Map<string, IKeepUploadTask[]>();
  for (const task of targets) {
    const id = task.downloadOptions.downloaderId;
    const group = byDownloader.get(id);
    if (group) group.push(task);
    else byDownloader.set(id, [task]);
  }

  let removed = 0;
  let refused = 0;
  let noHash = 0;
  let notFound = 0;
  let unreachable = 0;

  for (const [downloaderId, group] of byDownloader) {
    const torrents = await sendMessage("getClientTorrents", downloaderId).catch(() => null);
    const plan = planReseedCopyRemoval(
      group,
      torrents ? torrents.map((one: CTorrent) => ({ hash: one.infoHash, id: one.id })) : null,
    );
    noHash += plan.noHash;
    notFound += plan.notFound;
    if (plan.unreachable) {
      unreachable += 1;
      continue;
    }
    for (const id of plan.matched) {
      try {
        if (await sendMessage("deleteClientTorrent", { downloaderId, id, removeData: true })) removed += 1;
        else refused += 1;
      } catch {
        refused += 1;
      }
    }
  }

  // 四档「没删成」各说各的：连不上 / 下载器拒绝 / 记了 hash 但列表里没有 / 压根没记 hash。
  // 混成一句「部分失败」他就不知道该去下载器里核对哪几台（这一条删的是他的数据，核对得起）。
  const details: string[] = [];
  if (unreachable > 0) details.push(t("KeepUploadTask.withData.unreachable", { count: unreachable }));
  if (refused > 0) details.push(t("KeepUploadTask.withData.refused", { count: refused }));
  if (notFound > 0) details.push(t("KeepUploadTask.withData.notFound", { count: notFound }));
  if (noHash > 0) details.push(t("KeepUploadTask.withData.noHash", { count: noHash }));
  const join = t("KeepUploadTask.withData.detailJoin");
  if (removed > 0) {
    // 一条都没删成却带着「连不上」这类细节时，那句不能画成绿色 —— 他读到的是「失败了」
    const text = [t("KeepUploadTask.withData.removed", { count: removed }), ...details].join(join);
    runtimeStore.showSnakebar(text, { color: details.length ? "warning" : "success" });
  } else if (details.length) {
    runtimeStore.showSnakebar(details.join(join), { color: "warning" });
  }
}

async function deleteTask(task: IKeepUploadTask) {
  const choice = await confirmRemoval(t("KeepUploadTask.deleteConfirm"), [task.downloadOptions.downloaderId]);
  if (choice === "cancel") return;

  try {
    await sendMessage("deleteKeepUploadTask", task.id);
    // 删除前发出的那份列表读取，回来得再晚也不许把这一行铺回来（见 refreshTasksFromStorage 的注释）
    listEpoch += 1;
    tasks.value = tasks.value.filter((item) => item.id !== task.id);
    runtimeStore.showSnakebar(t("KeepUploadTask.deleteSuccess"), { color: "success" });
    if (choice === "withFiles") await removeClientCopies([task]);
  } catch (e) {
    runtimeStore.showSnakebar(t("KeepUploadTask.deleteError"), { color: "error" });
  }
}

/**
 * 逐条删，一条失败不影响其余，返回**真删掉的那些 id**。
 *
 * 原先这两处批量删除是整段包一个 try/catch：第一条抛错就跳出循环，后面的本轮不再试，
 * 而且紧跟其后的 `tasks.value` 过滤也一起被跳过 —— 界面上会留着**已经真删掉**的那几条
 * （刷新一次它们才消失）。同 v0.66.0 后台那条发送链上修掉的是同一个形状。
 *
 * 返回 id 而不是条数（v0.133.0）：勾了「连数据一起删」时，下载器那一步只许打在真删掉的这几条上 ——
 * 记录还在的任务被把数据删了，后台那一轮就会拿它去重下。
 */
async function deleteTasksByIds(ids: TKeepUploadTaskKey[]): Promise<TKeepUploadTaskKey[]> {
  const removed: TKeepUploadTaskKey[] = [];
  for (const id of ids) {
    try {
      await sendMessage("deleteKeepUploadTask", id);
      removed.push(id);
    } catch (e) {
      console.error("删除辅种任务失败：", id, e);
    }
  }
  tasks.value = tasks.value.filter((item) => !removed.includes(item.id));
  listEpoch += 1;
  return removed;
}

/** 删完那一句反馈：全删掉 / 一条都没删掉 / 只删掉一部分，三种话不一样，不许都报「删除成功」 */
function reportRemoval(removed: number, attempted: number) {
  if (removed === 0) {
    runtimeStore.showSnakebar(t("KeepUploadTask.deleteError"), { color: "error" });
  } else if (removed < attempted) {
    runtimeStore.showSnakebar(t("KeepUploadTask.deletePartially", { removed, failed: attempted - removed }), { color: "warning" });
  } else {
    runtimeStore.showSnakebar(t("KeepUploadTask.deleteSuccess"), { color: "success" });
  }
}

async function deleteSelectedTasks() {
  if (selectedTasks.value.length === 0) return;
  const ids = [...selectedTasks.value];
  // 记录删完 tasks.value 就换了，下载器那一步要用的那几条任务对象得在这儿先抄一份
  const targets = tasks.value.filter((task) => ids.includes(task.id));
  const downloaderIds = [...new Set(targets.map((task) => task.downloadOptions.downloaderId))];
  const msg = t("KeepUploadTask.deleteSelectedConfirm", { count: ids.length });
  // 整批只问一次，那颗勾选框对这一批一起生效：一台一台问等于把一次勾选拆成几十次点击
  const choice = await confirmRemoval(msg, downloaderIds);
  if (choice === "cancel") return;

  const removed = await deleteTasksByIds(ids);
  reportRemoval(removed.length, ids.length);
  selectedTasks.value = [];
  if (choice === "withFiles") await removeClientCopies(targets.filter((task) => removed.includes(task.id)));
}

/**
 * 工具栏那颗「移除已完成」：吃的是 `doneTasks`，也就是那一列正写着「辅种完成」的那一批。
 *
 * 这一颗与下面那颗「清空全部」**不给**「连下载器副本和数据一起删」那个勾选框（用户 2026-11-01 要的是
 * 「删除辅种任务时的确认框」，而这两颗点的是一整批）：一次点掉几十条 = 几十份内容的数据一起没了，
 * 而那两句话原先承诺的就是「只从助手的列表里去掉，下载器那些不受影响」。要删数据得逐条从他勾的任务上删。
 */
async function removeDoneTasks() {
  const ids = doneTasks.value.map((task) => task.id);
  if (ids.length === 0) return;
  const msg = t("KeepUploadTask.removeDoneConfirm", { count: ids.length });
  if (!(await confirmDanger(msg, "danger", t("common.remove")))) return;

  const removed = await deleteTasksByIds(ids);
  if (removed.length === ids.length) {
    runtimeStore.showSnakebar(t("KeepUploadTask.removeDoneSuccess", { count: removed.length }), { color: "success" });
  } else {
    reportRemoval(removed.length, ids.length);
  }
}

async function clearAllTasks() {
  if (!(await confirmDanger(t("KeepUploadTask.clearConfirm"), "danger", t("KeepUploadTask.clearAll")))) return;

  try {
    await sendMessage("clearKeepUploadTasks", undefined);
    listEpoch += 1;
    tasks.value = [];
    runtimeStore.showSnakebar(t("KeepUploadTask.clearSuccess"), { color: "success" });
  } catch (e) {
    runtimeStore.showSnakebar(t("KeepUploadTask.clearError"), { color: "error" });
  }
}

// 发送种子到下载器。返回「这一趟有没有真发出去」—— 那颗「设为基准种子」要等它成功才去删原基准
async function sendTorrentsToDownloader(
  task: IKeepUploadTask,
  items: IKeepUploadTask["items"],
  kind: TSendKind,
): Promise<boolean> {
  if (items.length === 0) return false;
  if (sending.value[task.id]) return false;

  const downloader = metadataStore.downloaders[task.downloadOptions.downloaderId];
  if (!downloader) {
    runtimeStore.showSnakebar(t("KeepUploadTask.downloaderNotFound"), { color: "error" });
    return false;
  }

  // 基准在 A、这一批要挂到 B 时不必再推一遍：跳过校验的辅种在 B 里找不到数据，
  // 推多少条就废多少条（用户 2026-10-11 那条失败就是这个原因）。怎么处置写在同一行的提示里。
  if (basePathMismatchOf(task)) {
    // 基准那条已经不在下载器里时，那一行不给处置（两颗键都要打在一条不存在的种子上），
    // 所以这句也不能说「先选一种处置」—— 说得出的是本轮修不回来，出路是换一条基准。
    runtimeStore.showSnakebar(
      task.baseLocal?.missingInClient
        ? t("KeepUploadTask.pathMismatch.sendBlockedBaseMissing")
        : t("KeepUploadTask.pathMismatch.sendBlocked"),
      { color: "error" },
    );
    return false;
  }

  sending.value[task.id] = kind;
  /** 本趟逐条的失败明细，跑完统一汇总（见下面的 sendPartiallyFailed） */
  const failedItems: { title: string; reason: string }[] = [];
  // 点下去就得有东西动：这一趟要等后台把 .torrent 下回来再 add，通常好几秒
  runtimeStore.showSnakebar(t("KeepUploadTask.sending", { count: items.length }), { color: "info" });

  try {
    // 「列表第一条、而基准又不是下载器里那条」= 这一条真要下全量，那一条不许跳过校验（见 sendOptions.ts）
    const baseEntry = task.baseLocal ? null : task.items[0];
    for (const item of items) {
      // 拼选项那份算式在 autoReseed.ts —— 后台那条自动链发的必须是**同一份**选项，
      // 抄第二份的话改一处漏一处，表现就是「手动发的能挂上、自动发的挂不上」
      const addTorrentOptions = buildReseedAddTorrentOptions({
        task,
        item,
        baseEntry,
        downloader,
        siteName: await metadataStore.getSiteName(item.site),
      });

      // ⚠️ 原来循环体里一条失败就 throw，整批中断：前 N-1 条已经推进下载器了，
      // 第 N 条失败后剩下的根本没发，而提示里只有一个失败原因 ——
      // 用户看到「发了 1 条」却不知道实际发了 3 条、剩 2 条没发。
      // 改成逐条收集成败，跑完整批再一次性报「几条成功 / 几条失败」。
      try {
        const result = await sendMessage("downloadTorrent", {
          torrent: {
            site: item.site,
            // 站点自己的种子 id：yemapt / mteam 那 7 个站拿它换下载链接，不传就是 `{success:false}`
            // 一句兜底文案，看不出是少字段。判据见 IKeepUploadTaskItem.id。
            id: item.id,
            title: item.title,
            subTitle: item.subTitle,
            link: item.url,
            // item.link 是详情页；下载链接为空时，后台需要它来动态解析真实下载地址。
            url: item.link,
            size: item.size,
          },
          downloaderId: task.downloadOptions.downloaderId,
          addTorrentOptions,
        });
        if (result.downloadStatus === "failed") {
          throw new Error(result.errorMessage || item.title);
        }
      } catch (itemError) {
        const raw = itemError instanceof Error ? itemError.message : String(itemError);
        failedItems.push({
          title: item.title,
          reason: raw.trim() === "Fails." ? t("KeepUploadTask.qBittorrentLegacyFails") : raw,
        });
      }
    }

    const succeededCount = items.length - failedItems.length;
    if (failedItems.length === 0) {
      runtimeStore.showSnakebar(t("KeepUploadTask.sendSingleSuccess"), { color: "success" });
      // 发出去不等于在做种：跳过校验之后「数据其实不在」只会以状态的形式冒出来，所以自己回来查一趟
      scheduleAutoRecheck(task.id);
      return true;
    }

    console.error(`[KeepUploadTask] 这一批有失败条目：${JSON.stringify(failedItems)}`);
    runtimeStore.showSnakebar(
      t("KeepUploadTask.sendPartiallyFailed", {
        succeeded: succeededCount,
        failed: failedItems.length,
        firstReason: failedItems[0]!.reason || failedItems[0]!.title,
      }),
      { color: succeededCount > 0 ? "warning" : "error" },
    );
    // 全军覆没才算这一趟没成；部分成功时基准该挪还是要挪（用户看的是列表顺序）
    if (succeededCount === 0) return false;
    scheduleAutoRecheck(task.id);
    return true;
  } catch (e) {
    const rawReason = e instanceof Error ? e.message : String(e);
    const reason = rawReason.trim() === "Fails." ? t("KeepUploadTask.qBittorrentLegacyFails") : rawReason;
    runtimeStore.showSnakebar(t("KeepUploadTask.sendSingleErrorWithReason", { reason }), { color: "error" });
    return false;
  } finally {
    sending.value[task.id] = undefined;
  }
}

/**
 * 设为基准种子 = 换下载源，一次做完（用户 2026-10-20：「替换基准后自动把原基准任务从下载器删除
 * 并自动发送新基准，把原来设为基准并发送的按钮删掉，因为设为基准后就会自动发送」）。
 *
 * 顺序是**先在内存里挪 → 再发 → 发成功才落盘并删旧基准**（v0.139.3 起）：
 * - 挪到第一位只为发送那一步认基准（`sendTorrentsToDownloader` 按 `task.items[0]` 判哪一条要下全量）；
 * - **发送前不写存储**：上次先落盘、发送却超时失败，存储里新条已经占着第一位，再点按钮直接
 *   因「已在第一位」提前返回没法重试，而这一分钟里后台自动辅种也把它当新基准发了出去；
 * - 发送失败原地把顺序退回（存储压根没动），按钮可以立刻重试，后台看到的也一直是旧基准；
 * - 发送成功才写存储，再删旧基准（删是不可逆的那一半）；删不掉就记一条待办交给后台下一轮收尾
 *   （`markPendingOldBase`，后台在 `entrypoints/background/utils/autoReseed.ts` 里执行）。
 */
/**
 * 记下「正在换成这一条基准」的过渡标记（`task.rebaseTo`）。
 * 必须在发送之前写进存储：发送期间存储里的 `items[0]` 还是旧基准，后台那一轮（以及页面这头的
 * 回查）若不知道要换的是哪一条，就会把刚进下载器、正在校验/下载的新基准当成「在下载的辅种条目」
 * 按异常暂停（用户 2027-01-02 那一幕）。规则见 `IKeepUploadTaskRebaseTo`。
 */
async function markRebaseTo(task: IKeepUploadTask, item: IKeepUploadTaskItem) {
  const hash = String(item.hash ?? "").trim().toLowerCase();
  if (!hash) return;
  const rebaseTo = { hash, title: item.title, at: Date.now() };
  try {
    await sendMessage("patchKeepUploadTaskRebaseTo", { taskId: task.id, rebaseTo });
    task.rebaseTo = rebaseTo;
  } catch {
    // 写不进标记不挡住换基准本身：发送照常走，只是少了过渡期的保护
  }
}

/** 清掉「正在换基准」过渡标记（发送失败 / 落盘成功 / 顺序保存失败都要清） */
async function clearRebaseTo(task: IKeepUploadTask) {
  if (!task.rebaseTo) return;
  try {
    await sendMessage("patchKeepUploadTaskRebaseTo", { taskId: task.id, rebaseTo: null });
  } catch {
    // 清不掉：标记带 `at`，超过 `REBASE_TO_TTL_MS` 会自己作废
  }
  task.rebaseTo = undefined;
}

async function setAsBaseTorrent(task: IKeepUploadTask, itemIndex: number) {
  if (itemIndex === 0 || sending.value[task.id]) {
    return;
  }

  // 将选中的种子移动到第一位（内存里先挪，供下面那次发送认基准）
  const item = task.items.splice(itemIndex, 1)[0];
  // splice 之后 items[0] 正是被换下去的那一条 —— 它就是「原基准」，留作发成功后要删的那条
  const oldBase = task.items[0];
  task.items.unshift(item);

  // 发送前先起过渡标记：发送期间后台/回查按它认「新基准正在路上」，不把正在校验/下载的新基准当异常暂停
  await markRebaseTo(task, item);

  const sent = await sendTorrentsToDownloader(task, [item], "base");
  if (!sent) {
    // 发送那一步自己已经报过原因了。顺序退回原样：存储一直没动过，界面也不能停在「新条已占第一位」
    task.items.splice(0, 1);
    task.items.splice(itemIndex, 0, item);
    await clearRebaseTo(task);
    runtimeStore.showSnakebar(t("KeepUploadTask.rebase.sendFailed"), { color: "warning" });
    return;
  }

  // 更新任务存储：新基准已经真的发出去了，这时候才把顺序落盘（后台自动辅种读的就是这份）
  try {
    await sendMessage("updateKeepUploadTask", task);
  } catch (e) {
    task.items.splice(0, 1);
    task.items.splice(itemIndex, 0, item);
    await clearRebaseTo(task);
    runtimeStore.showSnakebar(t("KeepUploadTask.setBaseError"), { color: "error" });
    console.error("[KeepUploadTask] 新基准已发送，但切换顺序保存失败，顺序已回退", e);
    return;
  }

  await clearRebaseTo(task);
  await dropOldBase(task, oldBase);
}

/**
 * 记下「旧基准还没从下载器删掉」的待办，交给后台自动辅种下一轮收尾。
 * 只通过专门的 patch 消息写（整条任务写回会把后台的进度盖掉或复活已清的待办）。
 */
async function markPendingOldBase(task: IKeepUploadTask, oldBase: IKeepUploadTaskItem | undefined) {
  const hash = String(oldBase?.hash ?? "").trim().toLowerCase();
  if (!hash) return;
  const pendingOldBase = { hash, title: oldBase?.title, at: Date.now() };
  try {
    await sendMessage("patchKeepUploadTaskPendingOldBase", { taskId: task.id, pendingOldBase });
    task.pendingOldBase = pendingOldBase;
  } catch {
    // 记不下只影响后台代删，不影响这次换基准
  }
}

/** 已经删掉（或确认不用删）就把待办清掉；`hash` 给了就只清那一条，不误清后来换出的新待办 */
async function clearPendingOldBase(task: IKeepUploadTask, hash?: string) {
  const pending = task.pendingOldBase;
  if (!pending) return;
  if (hash && String(pending.hash).toLowerCase() !== hash.toLowerCase()) return;
  try {
    await sendMessage("patchKeepUploadTaskPendingOldBase", { taskId: task.id, pendingOldBase: null });
  } catch {
    // 清待办失败：后台下一轮按同一判据（旧基准已不在列表里 → notFound）会自己清掉
  }
  task.pendingOldBase = undefined;
}

/**
 * 把原基准那一条从下载器里清掉，并把「为什么没清掉」说出来。
 *
 * `removeData: false` 是这一整段里最要紧的一个参数：这一批所有副本挂的就是那一份数据，
 * 连文件一起删等于把已经辅好的那些站一并停掉。判据本体在 `shared/rebaseOldBase.ts`
 * （那一份能直接跑断言），这里只负责把输入摊出来。
 *
 * 连不上下载器 / 下载器拒绝 / 删除报错 是**暂时性**失败：记一条待办，后台下一轮等新基准
 * 确认进下载器后重试（除非期间旧基准被别处删了 / 与别人共用这类终态）。
 */
async function dropOldBase(task: IKeepUploadTask, oldBase: IKeepUploadTaskItem | undefined) {
  const oldHash = String(oldBase?.hash ?? "").toLowerCase();
  // 连得上但列表里没这一条 = notFound；连不上 = 列表压根没拿到，两者在判据里是两档
  let entries: Array<{ hash?: string; id: CTorrent["id"] }> | null;
  try {
    const torrents: CTorrent[] = await sendMessage("getClientTorrents", task.downloadOptions.downloaderId);
    entries = torrents.map((one) => ({ hash: one.infoHash, id: one.id }));
  } catch {
    entries = null;
  }

  const result = decideOldBaseRemoval({
    oldHash,
    newHash: task.items[0]?.hash,
    sameInTask: task.items.filter((i) => String(i.hash ?? "").toLowerCase() === oldHash).length - 1,
    sameInOtherTasks: tasks.value
      .filter((other) => other.id !== task.id && other.downloadOptions.downloaderId === task.downloadOptions.downloaderId)
      .reduce((n, other) => n + other.items.filter((i) => String(i.hash ?? "").toLowerCase() === oldHash).length, 0),
    downloaderEntries: entries,
  });

  if (result.outcome !== "removed") {
    // 只有「下载器连不上」会自己好转；其余四档是终态（没记 hash / 新旧同一条 / 被别的条目共用 /
    // 下载器里已经没有这一条），不记待办，免得后台每分钟去碰一条本来就不该删的
    if (result.outcome === "unreachable") {
      await markPendingOldBase(task, oldBase);
    } else {
      await clearPendingOldBase(task, oldHash);
    }
    runtimeStore.showSnakebar(t("KeepUploadTask.rebase.kept", { reason: t(`KeepUploadTask.rebase.keep.${result.outcome}`) }), {
      color: "warning",
    });
    return;
  }

  try {
    const ok = await sendMessage("deleteClientTorrent", {
      downloaderId: task.downloadOptions.downloaderId,
      id: result.id,
      removeData: false,
    });
    if (ok) {
      await clearPendingOldBase(task, oldHash);
      runtimeStore.showSnakebar(t("KeepUploadTask.rebase.removed"), { color: "success" });
    } else {
      await markPendingOldBase(task, oldBase);
      runtimeStore.showSnakebar(t("KeepUploadTask.rebase.failed", { reason: t("KeepUploadTask.rebase.refused") }), {
        color: "error",
      });
    }
  } catch (e) {
    await markPendingOldBase(task, oldBase);
    runtimeStore.showSnakebar(
      t("KeepUploadTask.rebase.failed", { reason: e instanceof Error ? e.message : String(e) }),
      { color: "error" },
    );
  }
}

/** 正在换基准的那几条任务（只影响那颗键的 loading，不是闸门） */
const promotingBase = ref<Record<string, boolean>>({});

/** 五种拦下来的原因各说各的出路（写成字面 t()：防线③ 看不见拼出来的键） */
function promoteBaseBlockedText(reason: TPromoteBaseBlock): string {
  if (reason === "noHash") return t("KeepUploadTask.promoteBase.noHash");
  if (reason === "unreachable") return t("KeepUploadTask.promoteBase.unreachable");
  if (reason === "notInClient") return t("KeepUploadTask.promoteBase.notInClient");
  if (reason === "incomplete") return t("KeepUploadTask.promoteBase.incomplete");
  return t("KeepUploadTask.promoteBase.noPath");
}

/**
 * 把某一条待辅条目换成这一批的新基准 —— `baseLocal`（基准取自下载器）那种任务专用。
 * 用户 2026-11-01 那一屏：基准那条被删了，7 条里只剩 1 条在做种，他问「是不是得增加个编辑任务的功能」，
 * 拍下来的是这个最小形状 —— 那一条在做种的条目脚下就有完整数据，让它当新基准，其余各条才挂得上。
 *
 * 与上面那颗 `setAsBaseTorrent` 三处不同，都要说清：
 * - **不发任何东西，也不删原基准那条**。原基准要么已经没了（正是这一档的来由），要么还在为别的站
 *   做种 —— 顺手把它从下载器删掉是往用户数据上做一件他没要求的事；
 * - 被提上去的那一条**从 items 里移出**：`baseLocal` 型任务的基准不在这份列表里
 *   （判据在 `reseedStage` —— 那种任务的 others 就是整份 items），留着它等于让这一条自己挂自己；
 * - 换完**不催发送**：目录对不对由那一行按新基准的实时路径当场重判，不一致时照旧给那两颗处置键。
 */
async function promoteItemToBase(task: IKeepUploadTask, itemIndex: number) {
  const item = task.items[itemIndex];
  if (!item || promotingBase.value[task.id]) return;

  promotingBase.value[task.id] = true;
  try {
    const torrents = await sendMessage("getClientTorrents", task.downloadOptions.downloaderId).catch(() => null);
    const decided = decidePromoteItemToBase({ hash: item.hash, title: item.title, site: item.site }, torrents);
    if (decided.kind === "blocked") {
      runtimeStore.showSnakebar(promoteBaseBlockedText(decided.reason), { color: "warning", timeout: 12 });
      return;
    }
    const { baseLocal } = decided;
    const ok = await confirmDanger(
      t("KeepUploadTask.promoteBase.confirm", {
        name: baseLocal.name,
        n: task.items.length - 1,
        path: baseLocal.savePath,
      }),
      "primary",
      t("KeepUploadTask.promoteBase.ok"),
    );
    if (!ok) return;

    const items = task.items.filter((_, i) => i !== itemIndex);
    // 整块换掉：`moveToTaskPath` / `missingInClient` 都是**上一条基准**的记账，留着就是假话
    await sendMessage("updateKeepUploadTask", { ...task, items, baseLocal });
    task.items = items;
    task.baseLocal = baseLocal;
    runtimeStore.showSnakebar(t("KeepUploadTask.promoteBase.done", { name: baseLocal.name }), { color: "success" });
  } catch (e) {
    runtimeStore.showSnakebar(
      t("KeepUploadTask.promoteBase.failed", { reason: e instanceof Error ? e.message : String(e) }),
      { color: "error" },
    );
  } finally {
    promotingBase.value[task.id] = false;
  }
}

/**
 * 发送之后过一会儿自动回查一次。18 秒不是拍的：qBittorrent 那份列表走 `/sync/maindata`，
 * 客户端实例是带缓存复用的，而它自己那条闸写死 15 秒（`qBittorrent.ts:419`）——
 * 发完立刻查会拿到旧快照，刚加的那条根本还没进去，于是报「查不到」。
 */
const AUTO_RECHECK_DELAY_MS = 18_000;

const rechecking = ref(false);
/**
 * 对账结论**不在这个组件里存副本**了（原先是 `reseedStatuses` + `reseedStatusesAt` 两个 ref）：
 * 那份只活在组件里，换一页 / 重加载设置页就清空，于是明明刚查过、还把某条停了，
 * 界面上又写回「未回查」。现在它落在任务自己的 `verify` 上，见 `IKeepUploadTaskVerify`。
 */
const autoRecheckTimers = new Set<number>();

onUnmounted(() => {
  autoRecheckTimers.forEach((id) => window.clearTimeout(id));
  autoRecheckTimers.clear();
  if (autoRefreshTimer !== undefined) window.clearInterval(autoRefreshTimer);
  // 窗口里那条还没落地的尾随重读要撤掉：页面已经不在了，那一趟只会读到一份没人看的表
  refreshFromNotice.cancel();
  stopNoticeWatch?.();
});

function scheduleAutoRecheck(taskId: string) {
  const id = window.setTimeout(() => {
    autoRecheckTimers.delete(id);
    recheckSeeding([taskId]);
  }, AUTO_RECHECK_DELAY_MS);
  autoRecheckTimers.add(id);
}

/**
 * 点过那颗「把本地文件移到任务目录」之后，盯到它真的落地为止。
 *
 * 为什么要盯（用户 2026-10-12：「其实已经搬完了，但是还是提示这个，新旧目录在同一个盘符的时候
 * 移动是很快的，应该过几秒就检查的」）：界面上那条「目录不一致」读的是任务里记的
 * `baseLocal.savePath`，只有查过下载器才会更新，而发送又被这条不一致挡着 ⇒ 发送成功之后
 * 那趟 18 秒自动回查永远不会发生。于是同盘那种几秒就搬完的移动，警告可以一直挂着，
 * 直到用户手动点「回查做种状态」。
 *
 * 第一趟 6 秒、之后逐趟拉长到 2 分半：下载器那份列表自己有 15 秒缓存闸
 * （`qBittorrent.ts` 的 `getSyncData`：`Date.now() > lastSyncTimestamp + 15e3`），
 * 上一趟刚查过就只会拿回旧快照；拉长的那几档是给跨盘 / 大体积留时间。
 * 落地与否仍只有 `refreshBaseLocalPaths` 那一条判据，这里不另判一套。
 */
const MOVE_WATCH_DELAYS_MS = [6_000, 15_000, 30_000, 60_000, 120_000];

function watchBaseMoveLanded(taskId: TKeepUploadTaskKey, attempt = 0) {
  const id = window.setTimeout(() => {
    autoRecheckTimers.delete(id);
    void checkBaseMoveLanded(taskId, attempt);
  }, MOVE_WATCH_DELAYS_MS[attempt]);
  autoRecheckTimers.add(id);
}

async function checkBaseMoveLanded(taskId: TKeepUploadTaskKey, attempt: number) {
  const task = tasks.value.find((x) => x.id === taskId);
  /** 已经落地（或被别的流程清掉 / 任务已删）就不再盯 */
  if (!task?.baseLocal?.moveToTaskPath) return;

  try {
    const downloaderId = task.downloadOptions.downloaderId;
    const torrents = await sendMessage("getClientTorrents", downloaderId);
    if (refreshBaseLocalPaths([task], torrents, categoryTables.value[downloaderId]).length > 0) {
      // 写不回存储不打断这一趟：界面已经按新路径走，后台那一轮读的也是实时路径
      await sendMessage("updateKeepUploadTask", task).catch(() => {});
    }
    if (!task.baseLocal?.moveToTaskPath) {
      runtimeStore.showSnakebar(t("KeepUploadTask.pathMismatch.movedLanded"), { color: "success" });
      // 搬完了，还没发出去的那几条当场就推下去，不等下一分钟的定时器
      await advanceAutoReseed();
      return;
    }
    /**
     * 基准那条已经不在下载器里 ⇒ 没有任何东西会再报回它的新路径，「盯它落地」这一族
     * 结构上没了载体。那句「下载器仍未把基准数据移到任务目录」不能说 —— 它把「查不到这条种子」
     * 说成了「移动太慢」；这一行自己已经改口成「无法核对目录」（见模板里 `missingInClient` 那一支）。
     */
    if (task.baseLocal?.missingInClient) return;
  } catch {
    // 连不上下载器既不算落地也不算失败：下一趟再看，最后那趟仍然没落地才说一次
  }

  if (attempt + 1 >= MOVE_WATCH_DELAYS_MS.length) {
    runtimeStore.showSnakebar(t("KeepUploadTask.pathMismatch.moveTimeout"), { color: "warning", timeout: 12 });
    return;
  }
  watchBaseMoveLanded(taskId, attempt + 1);
}

/** 这一条任务里能拿去和下载器对账的那些（没记 infoHash 的要先走下面那条自动认亲） */
function trackableItems(task: IKeepUploadTask) {
  return task.items.filter((item) => String(item.hash ?? "").trim() !== "");
}

/**
 * 这一条任务此刻该显示哪一份对账结果。
 *
 * 判据只有一条：**查它的人把结论写在了任务上**（`verify`，见 `IKeepUploadTaskVerify`）。
 * 手动点「回查」、发送后 18 秒那次延迟查、后台每分钟那一轮，写的都是同一块，谁最后查谁覆盖 ——
 * 所以这里不再需要「页面那份 vs 后台那份」比时间（那正是它原先会退回「未回查」的地方）。
 */
function reseedStatusSource(task: IKeepUploadTask): Record<string, IReseedItemStatus> | undefined {
  return task.verify?.statuses;
}

/**
 * 拿下载器那边报的状态回查每条发出去的种子。
 * 结论是 `seedVerify.ts` 折的（那一份能直接跑断言）；这里只做取数、认亲、暂停、汇总。
 *
 * 「认亲」这一步是替用户补的：任务里没记 infoHash 的那些（旧任务、以及建任务那一步没拿到 hash 的），
 * 光报一句「重新建一次就有了」是把活儿推回给人 —— 下载器列表里往往就有那一条，按标题（其次按大小）
 * 能唯一对上的就把 hash 写回任务、照常对账。**对不出唯一的那条不动**：猜错等于把 A 站的状态记到
 * B 站种子头上，那比查不到更糟。
 *
 * `quiet` 只给进入这一页时那一趟自动回查用： suppress 的是「一切正常」那句总结，坏消息一条都不压
 * （判据见下面 `onMounted` 那条注释）。
 */
async function recheckSeeding(only?: TKeepUploadTaskKey[], { quiet = false } = {}) {
  const list = tasks.value.filter((task) => !only || only.includes(task.id));
  if (list.length === 0) {
    runtimeStore.showSnakebar(t("KeepUploadTask.recheck.none"), { color: "warning" });
    return;
  }

  // 同一台下载器只拉一次列表，多个任务共用那份
  const byDownloader = new Map<string, IKeepUploadTask[]>();
  for (const task of list) {
    const group = byDownloader.get(task.downloadOptions.downloaderId) ?? [];
    group.push(task);
    byDownloader.set(task.downloadOptions.downloaderId, group);
  }

  rechecking.value = true;
  let checked = 0;
  let seeding = 0;
  let wrong = 0;
  let pauseFailed = 0;
  let unreachable = 0;
  let linked = 0;
  let unlinked = 0;
  /** 这一轮真的查到过东西的任务（连不上的那台不算，不去覆盖它上次查到的结论） */
  const touched = new Set<IKeepUploadTask>();

  try {
    for (const [downloaderId, group] of byDownloader) {
      let torrents: CTorrent[];
      try {
        torrents = await sendMessage("getClientTorrents", downloaderId);
      } catch {
        // 连不上只当这一台没结果，别把已经查到的那几台一起报成失败
        unreachable++;
        continue;
      }

      // 先认亲：这一台名下、任务里没记 hash 的那些，认上了写回任务，下面才查得到
      const dirty = new Set<IKeepUploadTask>();
      for (const task of group) {
        for (const item of task.items) {
          if (String(item.hash ?? "").trim() !== "") continue;
          const outcome = linkItemToTorrent({ title: item.title, size: item.size }, torrents);
          if (outcome.kind === "linked") {
            item.hash = outcome.infoHash;
            dirty.add(task);
            linked++;
          } else {
            unlinked++;
          }
        }
      }

      // 顺手把「基准那份在哪」按下载器报的实路径刷新一次（判据与移动盯梢共用同一份）
      for (const task of refreshBaseLocalPaths(group, torrents, categoryTables.value[downloaderId])) dirty.add(task);

      for (const task of dirty) {
        await sendMessage("updateKeepUploadTask", task);
      }

      const index = new Map(torrents.map((t) => [String(t.infoHash).toLowerCase(), t]));
      for (const task of group) {
        // 基准那条的「还在下 / 正在校验」是进度，不是故障 —— 判成 wrong 会被下面那句自动暂停把基准停掉。
        // 换基准发送期间（`rebaseTo` 过渡标记）认「要换上去的那一条」为基准：此时存储里的 items[0] 还是旧基准，
        // 若不认标记，新基准会被当成「在下载的辅种条目」判 wrong 并暂停（用户 2027-01-02 那一幕）。
        const rebasePending = !task.baseLocal && isRebaseInFlight(task, Date.now());
        const baseHash = task.baseLocal
          ? ""
          : rebaseTargetHash(task, Date.now()) || String(task.items[0]?.hash ?? "").toLowerCase();
        /**
         * 在上一份结论上改，而不是整块换掉：一次回查只覆盖这次真的查到过的那几条 hash，
         * 没在列表里出现的旧条目留着（按 hash 存、不按序号，「设为基准种子」会重排 items）。
         */
        const statuses: Record<string, IReseedItemStatus> = { ...(task.verify?.statuses ?? {}) };
        let hit = 0;
        for (const item of trackableItems(task)) {
          const hash = String(item.hash).toLowerCase();
          checked++;
          hit++;
          const found = index.get(hash);
          const status = judgeReseedTorrent(
            found
              ? {
                  state: found.state,
                  rawState: found.raw?.state,
                  progress: found.progress,
                  isCompleted: found.isCompleted,
                }
              : undefined,
            { isBase: hash !== "" && hash === baseHash },
          );
          // 换基准过渡期里，旧基准此刻停在下载中 / 已暂停是中间态：按 pending 落库，
          // 和「停止暂停」同一口径，免得那几秒里界面闪一下「N 条未正常做种」。
          statuses[hash] =
            rebasePending && status.verdict === "wrong" ? { ...status, verdict: "pending" } : status;
          if (status.verdict === "seeding") seeding++;
          // 「校验失败要立刻暂停该种子」：判据里只有 wrong 会走到这里，中间态（正在校验、
          // 刚发出去还没进列表）不动它。换基准发送期间整个任务都不暂停 —— 新基准还在路上，
          // 旧基准也还没删，这一小段里动手只会打到自己人。
          if (shouldPauseReseed(status.verdict) && !rebasePending) {
            wrong++;
            /**
             * `found` 这半是消息类型逼出来的：`pauseClientTorrent` 的 `id` 原先标 `any`，
             * 于是这里写的是 `found?.id` —— 认不出这条时它会把 `undefined` 当 id 发出去，
             * 下载器回一句失败、那条还被算进「暂停失败，请在下载器中手动暂停」，而那台里
             * 根本没有这条种子。判 wrong 的前提本来就是「在列表里看到了它」
             * （`judgeReseedTorrent` 拿不到 probe 时回的是 notFound，见 seedVerify.ts:114），
             * 所以没有对象就没有可暂停的东西，直接跳过而不是发一个假 id。
             */
            if (found) {
              try {
                if (!(await sendMessage("pauseClientTorrent", { downloaderId, id: found.id }))) pauseFailed++;
              } catch {
                pauseFailed++;
              }
            }
          }
        }
        if (hit > 0) {
          task.verify = { statuses, at: Date.now() };
          touched.add(task);
        }
      }
    }
    // 结论要落进 IDB：这一份原先只活在组件的 ref 里，换一页就没了，界面上于是又写回「未回查」
    for (const task of touched) {
      await sendMessage("updateKeepUploadTask", task);
    }
  } finally {
    /**
     * 「查」到这里就结束了，那颗圈到这里就该撒手。
     *
     * 原先它一路押着下面那一轮后台推进（v0.90.2 起 `runAutoReseedTick` 改成等真跑完才回包），
     * 于是用户 2026-10-13 报的「回查做种状态的按钮怎么一直转圈圈，以前手动点用不了这么久」：
     * 一轮 tick 的长短**取决于这一批要发几条** —— 每条都要回站点取 .torrent 再交给下载器，
     * 八条就是十几二十秒；它还可能撞上后台自己那几趟快查（6/15/30/60 秒）正在跑，那种情况下
     * `runAutoReseedTick` 的串行锁要等**两轮**才回包。押着 loading 还有个连带后果：antd 在
     * loading 期间直接吃掉点击（`button/Button.js` 的 `handleClick`：`if (innerLoading) { preventDefault(); return }`），
     * 第二下点下去连反应都没有。v0.94.1 把这趟搬到进页面就自动跑之后，圈还是他**没点**也转。
     */
    rechecking.value = false;
  }

  // 查完当场把「该做的」做掉（发基准 / 发还没发出去的那几条），不等下一分钟。
  // 这一轮跑完由 `advanceAutoReseed` 自己重读一次存储，界面该翻的照样翻 —— v0.90.2 那句
  // 「点了回查，什么都没发生」不会因为这行挪到 loading 之外回来。
  await advanceAutoReseed();

  if (linked > 0) {
    runtimeStore.showSnakebar(t("KeepUploadTask.recheck.linked", { count: linked }), { color: "info" });
  }

  if (checked === 0) {
    // 一条都没查成。两种来路要分开说：那几台没连上 ≠ 任务没记 infoHash，
    // 报错了原因会把人往错的方向引（台架 c=offline 那趟量出来的）
    if (unreachable > 0) {
      runtimeStore.showSnakebar(t("KeepUploadTask.recheck.unreachable", { count: unreachable }), { color: "warning" });
    } else {
      runtimeStore.showSnakebar(t("KeepUploadTask.recheck.none"), { color: "warning" });
    }
    return;
  }

  if (wrong > 0) {
    runtimeStore.showSnakebar(
      t(pauseFailed > 0 ? "KeepUploadTask.recheck.wrongAndPauseFailed" : "KeepUploadTask.recheck.wrong", {
        count: wrong,
        failed: pauseFailed,
      }),
      { color: "error", timeout: 12 },
    );
  } else if (unreachable > 0) {
    runtimeStore.showSnakebar(t("KeepUploadTask.recheck.unreachable", { count: unreachable }), { color: "warning" });
  } else if (!quiet) {
    runtimeStore.showSnakebar(t("KeepUploadTask.recheck.summary", { total: checked, seeding }), { color: "success" });
  }

  if (unlinked > 0) {
    runtimeStore.showSnakebar(t("KeepUploadTask.recheck.unlinked", { count: unlinked }), {
      color: "warning",
      timeout: 12,
    });
  }
}

const reseedVerdictText = computed<Record<TReseedVerdict, string>>(() => ({
  seeding: t("KeepUploadTask.recheck.state.seeding"),
  wrong: t("KeepUploadTask.recheck.state.wrong"),
  paused: t("KeepUploadTask.recheck.state.paused"),
  pending: t("KeepUploadTask.recheck.state.pending"),
  notFound: t("KeepUploadTask.recheck.state.notFound"),
}));

/**
 * 一条结论在界面上怎么说。两处用（展开行那一颗徽标 + 悬停里逐条明细），只这一份判法 ——
 * 同一页两个说法是他反复指过的那类缺陷。
 *
 * `pending` 里要单独拎出「其实已经判出来了：它正在下载」那一半。基准那条「还在下」之所以翻成
 * `pending`，只是为了别被 `wrong` 一路带去自动暂停（v0.59.1），可「待确认」说的是「还没判出来」，
 * 于是那一格读起来像卡住了 —— 他 2026-10-10 指着它说「这个应该是下载中(0%)」。
 * 结论本身不动（`wrong` / 暂停 / 排序档位都不受影响），只换措辞。
 */
function itemVerdictText(status?: IReseedItemStatus): string {
  // 校验中的进度是校验进度，不是下载进度：先说「校验中」再说「下载中」
  if (status?.verdict === "pending" && status.checking) {
    const label = t("KeepUploadTask.recheck.state.checking");
    return typeof status.progress === "number" ? `${label} ${Math.round(status.progress)}%` : label;
  }
  if (status?.verdict === "pending" && status.downloading) {
    const label = t("KeepUploadTask.recheck.state.downloading");
    // 没报进度就只说「下载中」，不替下载器编一个 0%
    return typeof status.progress === "number" ? `${label} ${Math.round(status.progress)}%` : label;
  }
  return reseedVerdictText.value[status?.verdict ?? "notFound"];
}

/**
 * 进度阶段那一行的标签。写成 computed 而不是顶层常量：切语言要重算（AGENTS §3.4 那条）。
 * `wrong` 那一档不在这里 —— 它的文字带着条数，见 `stageText`。
 */
const reseedStageLabel = computed<Record<Exclude<TReseedStage, "wrong">, string>>(() => ({
  idle: t("KeepUploadTask.recheck.stage.idle"),
  baseMissing: t("KeepUploadTask.recheck.stage.baseMissing"),
  baseDownloading: t("KeepUploadTask.recheck.stage.baseDownloading"),
  baseReady: t("KeepUploadTask.recheck.stage.baseReady"),
  reseeding: t("KeepUploadTask.recheck.stage.reseeding"),
  done: t("KeepUploadTask.recheck.stage.done"),
}));

const RESEED_STAGE_COLOR: Record<TReseedStage, string> = {
  idle: "default",
  baseMissing: "warning",
  baseDownloading: "processing",
  baseReady: "warning",
  reseeding: "processing",
  done: "success",
  wrong: "error",
};

/**
 * 这一条任务走到哪一步了（他 2026-10-09：「要能看到辅种进度」）。
 * 判据本身在 `seedVerify.ts` 的 `reseedStage`（那份能直接跑断言），这里只负责把任务摊成它要的输入：
 * 基准 = `baseLocal` 那种任务不在 items 里（基准是下载器已有的另一条），否则就是 items[0]
 * —— 发送那颗「基准」的一直是第一颗。
 */
function taskStage(task: IKeepUploadTask) {
  const perTask = reseedStatusSource(task);
  const list = trackableItems(task);
  const baseLocal = !!task.baseLocal;
  const statusOf = (item: IKeepUploadTask["items"][number]) => perTask?.[String(item.hash).toLowerCase()];
  /**
   * 换基准发送期间以过渡标记（`rebaseTo`）那一条为基准：那一刻存储里的 `items[0]` 还可能是旧基准，
   * 不认标记就会把「正在校验 / 下载的新基准」按旧顺序算成辅种条目，进度那一列跟着报错。
   */
  const rebaseHash = baseLocal ? "" : rebaseTargetHash(task, Date.now());
  const baseItem = rebaseHash
    ? list.find((item) => String(item.hash).toLowerCase() === rebaseHash)
    : list[0];
  return reseedStage({
    checked: !!perTask,
    baseLocal,
    base: baseLocal || !baseItem ? undefined : statusOf(baseItem),
    others: (baseLocal ? list : list.filter((item) => item !== baseItem)).map(statusOf),
    untracked: task.items.length - list.length,
  });
}

const stageColorOf = (task: IKeepUploadTask) => RESEED_STAGE_COLOR[taskStage(task).stage];

/**
 * 「操作」那三颗手动发送键的闸，吃的就是「做种状态」那一列同一个 `taskStage` ——
 * 判据本体在 `seedVerify.ts`（那份能直接跑断言），这里只把任务摊成档位。
 */
const taskBaseAlreadySent = (task: IKeepUploadTask) => baseAlreadySent(taskStage(task).stage);
const taskNothingLeftToReseed = (task: IKeepUploadTask) => nothingLeftToReseed(taskStage(task).stage);

/** 阶段那一行的文字：只有百分比和 x/y 计数接在标签后面（标签本身不带参数，切语言才重算得动） */
function stageText(task: IKeepUploadTask): string {
  const info = taskStage(task);
  const stage = info.stage;
  // wrong 那一档直接报数，不写「未正常做种」再在第二行重复一遍条数
  if (stage === "wrong") return t("KeepUploadTask.recheck.stage.wrong", { count: info.wrongCount });
  const label = reseedStageLabel.value[stage];
  // 没报进度就只说「基准下载中」，不替下载器编一个 0%（同 v0.60.3 那条 `toPercent` 的口径）。
  // 校验中时下载器给的 progress 是**校验进度**：说成「基准下载中」是把校验当成了下载（用户 2027-01-02 截图）。
  if (stage === "baseDownloading") {
    const text = info.baseChecking ? t("KeepUploadTask.recheck.stage.baseChecking") : label;
    return typeof info.progress === "number" ? `${text} ${Math.round(info.progress)}%` : text;
  }
  // x/y 的分母是除基准外的条数：基准是前提，不算进「辅种进度」
  if ((stage === "reseeding" || stage === "done") && info.totalCount > 0) {
    return `${label} ${info.doneCount}/${info.totalCount}`;
  }
  return label;
}

/**
 * 第二行：阶段那个词装不下的那条信息 —— 有几条压根没记下 infoHash，连查都没法查。
 * 不写这一行，「辅种完成 3/3」会被读成「全都对上了」，而那 2 条其实没人看过。
 */
function stageDetail(task: IKeepUploadTask): string {
  const untracked = task.items.length - trackableItems(task).length;
  return untracked > 0 ? t("KeepUploadTask.recheck.stage.untracked", { count: untracked }) : "";
}

/**
 * 界面上正写着「辅种完成」的那些任务 —— 工具栏那颗「移除已完成」删的就是这一批。
 *
 * 判据**故意复用** `taskStage`（也就是那一列画出来的那一档），不另算一套：
 * 用户在表里看到什么，点这颗就移除什么。要是这里按 `autoState.completedAt` 或
 * `verify` 全 seeding 自己判一遍，就会出现「那一列还写着辅种中，任务却没了」或反过来
 * 「写着辅种完成，点了却说没有可移除的」—— 同一件事两套口径迟早对不上账。
 */
const doneTasks = computed(() => tasks.value.filter((task) => taskStage(task).stage === "done"));

/** 徽标报出来的那一档结论是哪一种（排序按它折权重，不按显示文字） */
type TReseedKind = "seeding" | "paused" | "pending" | "untracked" | "notFound" | "wrong";

/** 这一条任务现在最该说出口的那个结论（异常优先报出来） */
function reseedSummary(
  record: IKeepUploadTask,
): { color: string; text: string; kind: TReseedKind } | null {
  const perTask = reseedStatusSource(record);
  if (!perTask) return null;
  const sum = summarizeReseed(
    trackableItems(record).map((item) => perTask[String(item.hash).toLowerCase()]),
    record.items.length - trackableItems(record).length,
  );
  if (sum.wrong > 0)
    return { kind: "wrong", color: "error", text: t("KeepUploadTask.recheck.count.wrong", { count: sum.wrong }) };
  if (sum.notFound > 0)
    return { kind: "notFound", color: "warning", text: t("KeepUploadTask.recheck.count.notFound", { count: sum.notFound }) };
  if (sum.pending > 0)
    return {
      kind: "pending",
      color: "processing",
      text: t("KeepUploadTask.recheck.count.pending", { count: sum.pending }),
    };
  if (sum.paused > 0)
    return { kind: "paused", color: "default", text: t("KeepUploadTask.recheck.count.paused", { count: sum.paused }) };
  if (sum.seeding > 0)
    return { kind: "seeding", color: "success", text: t("KeepUploadTask.recheck.count.seeding", { count: sum.seeding }) };
  if (sum.untracked > 0)
    return { kind: "untracked", color: "default", text: t("KeepUploadTask.recheck.state.untracked") };
  return { kind: "notFound", color: "default", text: t("KeepUploadTask.recheck.state.notFound") };
}

/**
 * 「做种状态」列的排序权重。
 *
 * 这套序**不是**上面那条「最该说出口」的优先级：那条在有正常项时会让「在做种」盖过少数派
 * （4 条正常 + 1 条认不出 → 徽标报在做种），而排序要的是「越该先看的排前面」，
 * 所以「认不出」（等于完全没法判）压在「在做种」之上。两套混成一套会有一边说谎。
 * 「未回查」单独给最低一档：它不是一个结论，不该挤在结论中间。
 */
const RESEED_RANK: Record<TReseedKind, number> = {
  seeding: 1,
  paused: 2,
  pending: 3,
  untracked: 4,
  notFound: 5,
  wrong: 6,
};

function reseedRank(record: IKeepUploadTask): number {
  const sum = reseedSummary(record);
  return sum ? RESEED_RANK[sum.kind] : 0;
}

/** 悬停里逐条列明：标题 + 结论 + 下载器那边那条的原样状态 */
function reseedRows(record: IKeepUploadTask) {
  const perTask = reseedStatusSource(record) ?? {};
  return record.items.map((item, index) => {
    const hash = String(item.hash ?? "").toLowerCase();
    const status = hash ? perTask[hash] : undefined;
    return {
      key: hash || String(index),
      title: item.title,
      text: hash ? itemVerdictText(status) : t("KeepUploadTask.recheck.state.untracked"),
      raw: status?.rawState ?? "",
    };
  });
}

/**
 * 展开列表里那一条在下载器那边的结论。
 *
 * 数据就是「做种状态」列悬停明细那一份（`reseedStatusSource` 挑出来的那份，按 infoHash 存），这里只是换个地方摆出来 ——
 * 不另算一套判据，否则同一页会出现两个说法。
 * 「未回查」单独一档：那不是一个结论，把它写成「下载器中未找到」是骗人（他 2026-10-09 要的就是这一列能在每条上看到）。
 */
const RESEED_VERDICT_COLOR: Record<TReseedVerdict, string> = {
  seeding: "success",
  wrong: "error",
  paused: "default",
  pending: "processing",
  notFound: "warning",
};
function itemReseed(record: IKeepUploadTask, item: IKeepUploadTask["items"][number]) {
  const perTask = reseedStatusSource(record);
  if (!perTask) return { color: "default", text: t("KeepUploadTask.recheck.state.idle") };
  const hash = String(item.hash ?? "").toLowerCase();
  if (!hash) return { color: "default", text: t("KeepUploadTask.recheck.state.untracked") };
  const status = perTask[hash];
  if (!status) return { color: "warning", text: reseedVerdictText.value.notFound };
  return { color: RESEED_VERDICT_COLOR[status.verdict], text: itemVerdictText(status) };
}

// 发送基准种子到下载器
function sendBaseTorrent(task: IKeepUploadTask) {
  const items = task.items.slice(0, 1);
  void sendTorrentsToDownloader(task, items, "base");
}

// 发送其他种子到下载器
async function sendOtherTorrents(task: IKeepUploadTask) {
  if (task.items.length <= 1) return;
  if (!(await confirmDanger(t("KeepUploadTask.sendConfirm", { count: task.items.length - 1 })))) return;
  const items = task.items.slice(1);
  void sendTorrentsToDownloader(task, items, "other");
}

// 发送所有种子到下载器
async function sendAllTorrents(task: IKeepUploadTask) {
  if (!(await confirmDanger(t("KeepUploadTask.sendConfirm", { count: task.items.length })))) return;
  const items = task.items.slice(0);
  void sendTorrentsToDownloader(task, items, "all");
}

/** 「只发送」：把这一条发出去，基准不动（他 2026-10-09：「应该还可以单独发送和单独换基准」） */
async function sendOneOnly(task: IKeepUploadTask, index: number) {
  const item = task.items[index];
  if (!item) return;
  await sendTorrentsToDownloader(task, [item], `one:${index}`);
}

// 复制下载链接
async function copyLinksToClipboard(task: IKeepUploadTask) {
  const urls = task.items.map((item) => item.url).join("\n");
  try {
    await navigator.clipboard.writeText(urls);
    runtimeStore.showSnakebar(t("KeepUploadTask.copySuccess", { count: task.items.length }), { color: "success" });
  } catch (e) {
    runtimeStore.showSnakebar(t("KeepUploadTask.copyError"), { color: "error" });
  }
}
</script>

<template>
  <!-- 顶部那条 a-alert 页标题去掉了：左侧导航已经标出当前页，再占一条只是把表格往下推。
       外壳也不再是 a-card：卡片头的垂直 padding 实测是 0（`padding: 0 headerPadding`，
       高度只靠 min-height），size="small" 下头高 38px，32px 的按钮塞进去只剩上下各 3px ——
       整条贴到窗口顶。现在用 .page 网格：48px 工具条一行 + 白底面板一行（见 style.css）。 -->
  <div class="page">
    <a-flex align="center" gap="small" wrap justify="space-between" class="page-bar">
      <a-flex align="center" gap="small" wrap>
        <a-button type="primary" danger :disabled="selectedTasks.length === 0" @click="deleteSelectedTasks">
          <template #icon>
            <DeleteOutlined />
          </template>
          <span class="ml-1">{{ t("common.remove") }}</span>
        </a-button>

        <a-button type="primary" danger :disabled="doneTasks.length === 0" @click="removeDoneTasks">
          <template #icon>
            <DeleteOutlined />
          </template>
          <span class="ml-1">{{ t("KeepUploadTask.removeDone") }}</span>
        </a-button>

        <a-button type="primary" danger :disabled="tasks.length === 0" @click="clearAllTasks">
          <template #icon>
            <DeleteOutlined />
          </template>
          <span class="ml-1">{{ t("KeepUploadTask.clearAll") }}</span>
        </a-button>

        <a-button :loading="rechecking" @click="recheckSeeding()">
          <template #icon>
            <SyncOutlined />
          </template>
          <span class="ml-1">{{ t("KeepUploadTask.recheck.button") }}</span>
        </a-button>

        <a-button @click="showUsageDialog = true">
          <template #icon>
            <QuestionCircleOutlined />
          </template>
          <span class="ml-1">{{ t("common.howToUse") }}</span>
        </a-button>
      </a-flex>

      <!-- 右端那一组：名称搜索 + 分类筛选 + 状态筛选（用户 2026-10-19：「这个界面要支持名称搜索和
           分类筛选」「还要支持状态的筛选」）。
           三个控件共用一层 .page-bar-extra（全站口径：右端只有一个控件时 class 直接挂控件上，
           多个才包一层，见 style.css 那条注释）。
           宽度给行内 style 而不是 scoped class —— Select 是多根 / 带 portal，根元素拿不到本组件的
           data-v-*，`.xxx { width }` 挂上去一条都不生效（AGENTS §3.4）。 -->
      <a-flex align="center" gap="small" wrap class="page-bar-extra">
        <a-input
          v-model:value="searchWord"
          allow-clear
          :placeholder="t('common.search')"
          style="width: 220px; min-width: 120px"
        >
          <template #prefix>
            <SearchOutlined />
          </template>
        </a-input>
        <a-select v-model:value="categoryFilter" :options="categoryOptions" style="width: 140px" />
        <a-select v-model:value="stageFilter" :options="stageOptions" style="width: 160px" />
      </a-flex>
    </a-flex>

    <!-- 面板只负责给表格一块白底表面；这页的表格没有 scroll.y，内部滚动就由面板接管。
         scroll 只给 x 不给 y：fixed 布局下标题列是唯一的自适应列，窗口比「其它列宽合计」还窄时
         它会被压成 0 宽（实测 822px 视口下标题列 clientWidth = 0，整行看不见标题）。
         这条 min-width 给标题留出下限，窗口再窄就横向滚动，而不是把标题挤没；
         宽窗口下 min-width:100% 仍然铺满，标题跟着变宽。 -->
    <div ref="pagePanel" class="page-panel">
    <a-table
      bordered
      :columns="columns"
      :data-source="tableRows"
      :loading="loading"
      :pagination="pagination"
      :expandable="{ showExpandColumn: true }"
      :scroll="{ x: 1480 }"
      :row-selection="{
        selectedRowKeys: selectedTasks,
        onChange: (keys: (string | number)[]) => (selectedTasks = keys as TKeepUploadTaskKey[]),
        getCheckboxProps: rowCheckboxProps,
      }"
      row-key="id"
      size="small"
      @change="onTableChange"
    >
      <template #bodyCell="{ column, record }">
        <template v-if="column.key === 'site'">
          <HoverTip :text="siteNameOf(rowSiteId(record))" placement="right">
            <SiteFavicon :site-id="rowSiteId(record)" :size="18" />
          </HoverTip>
        </template>

        <!-- 这一格只放标题：主标题 + 副标题两行，和搜索结果那一列同一个形状。
             保存路径 / 基准种子原先挤在这里，现在自成一列（见下面的 savePath 分支）。
             每行外面包一层 div：块级那一层才是裁切的主体（`text-overflow` 挂在不换行的块上才出省略号）。
             条目行也走这一格（比任务标题小一档、不加粗），展开后标题就在标题列，不再另起一块。

             这里刻意用 CSS 截断 + a-popover，不用 a-typography-text 的 ellipsis：Typography 的
             ellipsis 要把子节点折成纯文本去量宽度，实测那一格渲染出来只剩一个注释占位和一段裸文本 ——
             里面的 a 标签整个被丢掉，也就是说任务行的标题一直点不动（原先只有展开列表那颗能点）。
             换成现在这个写法，两种行都是真链接，全文揭示也不走原生 title（同 TorrentTitleTd.vue 那处注释的理由）。
             ⚠️ 这段注释里不许写字面的标签闭合串：模板解析器会把它当真的结束标签，整份 SFC 编译不过。 -->
        <template v-else-if="column.key === 'title'">
          <div>
            <div class="task-title text-truncate">
              <a-popover trigger="hover" placement="topLeft" :mouse-enter-delay="0.4">
                <template #content>
                  <div class="reveal-text">{{ rowTitle(record) }}</div>
                </template>
                <a :href="rowLink(record)" target="_blank" rel="noopener noreferrer nofollow" class="text-decoration-none">
                  {{ rowTitle(record) }}
                </a>
              </a-popover>
            </div>
            <div v-if="rowSubTitle(record)" class="task-subtitle text-truncate">
              <a-popover trigger="hover" placement="topLeft" :mouse-enter-delay="0.4">
                <template #content>
                  <div class="reveal-text">{{ rowSubTitle(record) }}</div>
                </template>
                <span>{{ rowSubTitle(record) }}</span>
              </a-popover>
            </div>
            <!-- 做种/下载人数只有条目行报得出；任务那一行看「种子数」列的条数 -->
            <div v-if="record.kind === 'item'" class="task-subtitle">
              {{ t("KeepUploadTask.seeders") }}{{ record.item.seeders ?? "-" }},
              {{ t("KeepUploadTask.leechers") }}{{ record.item.leechers ?? "-" }}
            </div>
          </div>
        </template>

        <!-- 保存路径是任务级的：条目行不重复父任务那一格（两行一样的字只会把行撑高） -->
        <template v-else-if="column.key === 'savePath'">
          <div v-if="record.kind === 'task'">
            <div class="path-line">
              <a-typography-text class="task-line" :ellipsis="{ tooltip: savePathLine(record.task) }">
                {{ savePathLine(record.task) }}
              </a-typography-text>
              <!-- 「移到哪个目录」的常规入口（用户 2026-11-03）。下面那两颗键只在系统判出「目录不一致」
                   时才画，而且方向是写死的（只能往任务目录那一个方向挪）；这一颗什么时候都在，目标由他填。
                   ⚠️ 必须与那个 typography **并排**、不许塞进它的默认插槽：`:ellipsis` 要把子节点折成
                   纯文本去量宽度，元素子节点整个丢掉（AGENTS §3.4），表现是文字照常显示而这颗键点不动。
                   也没有做成「整格可点」—— 这一格在下面那一支还挂着两颗 link 键，外层 @click 会和它们
                   抢一次点击（点「改用本地那份的目录」会同时弹出这个框）。 -->
              <a-tooltip :title="t('KeepUploadTask.editSavePath')">
                <a-button
                  size="small"
                  type="text"
                  :loading="probingPath === record.task.id"
                  @click="openMovePathDialog(record.task)"
                >
                  <template #icon>
                    <EditOutlined />
                  </template>
                </a-button>
              </a-tooltip>
            </div>
            <!-- 基准不在任务里的那种任务：数据是下载器里已有的另一条，得说清楚是哪条，
                 否则用户看到的是「只有一颗种子的辅种任务」，不知道它在往什么上挂 -->
            <div v-if="record.task.baseLocal">
              <a-typography-text class="task-line" :ellipsis="{ tooltip: baseLocalLine(record.task) }">
                {{ baseLocalLine(record.task) }}
              </a-typography-text>
            </div>
            <!-- 目录不一致就是这一行失败的来源，所以警告和两颗处置就近放在这一格里，不另开弹窗：
                 要改的就是这一格写着的那两条路径。基准的实际路径原先整页都看不到
                 （上面那行只写基准的名字），所以那句说明里把两条都点出来。 -->
            <div v-if="basePathMismatchOf(record.task)" class="path-mismatch">
              <!-- 基准那条已经不在下载器里（`missingInClient` 由回查/盯梢/后台那三趟刷写）：那两条路径里
                   基准这一头是一份**再也刷不到**的快照 —— 下载器不会再报它的路径，所以这一句既
                   核对不了、也不会自己消失。那颗「把本地文件移到任务目录」点下去是打在一条不存在的
                   种子上（要发那个 id），所以这一支只留「改用本地那份的目录」—— 它只改记录，
                   不碰下载器，而它恰好是这种任务**唯一还能点得动**的出路（条目行那颗「设为基准种子」
                   对 `baseLocal` 这种任务是禁用着的）。
                   ⚠️ 发送那道闸不在本轮改动范围（见 `IKeepUploadTaskLocalBase.missingInClient` 的注释）。 -->
              <template v-if="record.task.baseLocal?.missingInClient">
                <a-tooltip :title="t('KeepUploadTask.pathMismatch.baseMissingTip')">
                  <span class="path-mismatch-text">
                    <ExclamationCircleOutlined class="cell-icon" />
                    {{ t("KeepUploadTask.pathMismatch.baseMissing") }}
                  </span>
                </a-tooltip>
                <div class="path-mismatch-actions">
                  <a-button type="link" size="small" @click="useLocalBasePath(record.task)">
                    {{ t("KeepUploadTask.pathMismatch.useBase") }}
                  </a-button>
                </div>
              </template>
              <template v-else>
                <a-tooltip :title="pathMismatchTip(record.task)">
                  <span class="path-mismatch-text">
                    <ExclamationCircleOutlined class="cell-icon" />
                    {{ t("KeepUploadTask.pathMismatch.short") }}
                  </span>
                </a-tooltip>
                <div v-if="record.task.baseLocal?.moveToTaskPath" class="path-mismatch-hint">
                  {{ t("KeepUploadTask.pathMismatch.moving") }}
                </div>
                <div v-else class="path-mismatch-actions">
                  <a-button type="link" size="small" @click="useLocalBasePath(record.task)">
                    {{ t("KeepUploadTask.pathMismatch.useBase") }}
                  </a-button>
                  <a-button
                    type="link"
                    size="small"
                    :loading="!!movingBase[record.task.id]"
                    @click="moveLocalBaseToTaskPath(record.task)"
                  >
                    {{ t("KeepUploadTask.pathMismatch.moveBase") }}
                  </a-button>
                </div>
              </template>
            </div>
          </div>
        </template>

        <template v-else-if="column.key === 'size'">
          {{ sizeText(rowSize(record)) }}
        </template>

        <!-- 这一列第一行是**进度阶段**（他 2026-10-09：「要能看到现在是已发基准、基准下载完成还是在辅种」）。
             原先这一格只有折出来的结论（异常优先），报的是「有没有问题」，不是「走到哪一步」。
             第二行只放阶段那个词装不下的数（几条没正常做种 / 几条没记 infoHash）。
             悬停看逐条明细，含客户端原样的状态串：判据要是不对，人自己能看出是哪一条折错了。
             没查过时老实写「未回查」而不是留空、更不是「正常」—— 替用户说过「没问题」而其实没看过，
             是会比报错更糟的谎。 -->
        <template v-else-if="column.key === 'seedState'">
          <div v-if="record.kind === 'task'">
            <div>
              <a-popover
                v-if="reseedStatusSource(record.task)"
                trigger="hover"
                placement="left"
                :mouse-enter-delay="0.4"
              >
                <template #content>
                  <div class="reseed-detail">
                    <!-- 这份结论是哪一次查的：现在它会一直留在任务上（换页、重加载都在），
                         所以必须同时说清它是几点看到的，否则三小时前那份看着像刚查的。 -->
                    <div v-if="record.task.verify" class="text-grey mb-1">
                      {{ t("KeepUploadTask.recheck.checkedAt", { time: formatDate(record.task.verify.at) }) }}
                    </div>
                    <div v-for="row in reseedRows(record.task)" :key="row.key" class="reseed-detail-row">
                      <span class="reseed-detail-title">{{ row.title }}</span>
                      <span>{{ row.text }}</span>
                      <span v-if="row.raw" class="text-grey">{{ row.raw }}</span>
                    </div>
                  </div>
                </template>
                <a-tag :color="stageColorOf(record.task)">{{ stageText(record.task) }}</a-tag>
              </a-popover>
              <a-tag v-else :color="stageColorOf(record.task)">{{ stageText(record.task) }}</a-tag>
            </div>
            <div v-if="stageDetail(record.task)" class="task-subtitle">{{ stageDetail(record.task) }}</div>
          </div>
          <a-tag v-else :color="itemReseed(record.task, record.item).color">
            {{ itemReseed(record.task, record.item).text }}
          </a-tag>
        </template>

        <template v-else-if="column.key === 'count'">
          {{ record.kind === "task" ? record.task.items.length : "" }}
        </template>

        <template v-else-if="column.key === 'time'">
          {{ record.kind === "task" ? formatDate(record.task.time) : "" }}
        </template>

        <template v-else-if="column.key === 'completedAt'">
          {{
            record.kind === "task"
              ? record.task.autoState?.completedAt
                ? formatDate(record.task.autoState.completedAt)
                : "-"
              : ""
          }}
        </template>

        <template v-else-if="column.key === 'action'">
          <a-space v-if="record.kind === 'task'" :size="0">
            <!-- baseLocal 那种任务里只有一条，而那一条就是「要挂上去的本站」，不是基准：基准在下载器里。
                 所以这两颗没有对象 —— 他 2026-10-09 要求的是**按住不给点**而不是藏起来（「这个按钮就应该是不可用的」），
                 藏起来会让人以为这一版没做这个功能，按住了 + 悬停说原因才是「这里确实不需要」。 -->
            <a-tooltip
              :title="
                record.task.baseLocal
                  ? t('KeepUploadTask.sendBaseDisabled')
                  : taskBaseAlreadySent(record.task)
                    ? t('KeepUploadTask.sendBaseAlready')
                    : t('KeepUploadTask.sendBaseTorrent')
              "
            >
              <a-button
                size="small"
                type="text"
                :loading="sendingOf(record.task.id) === 'base'"
                :disabled="
                  !!record.task.baseLocal || !!sendingOf(record.task.id) || taskBaseAlreadySent(record.task)
                "
                @click="sendBaseTorrent(record.task)"
              >
                <template #icon>
                  <NumberOutlined />
                </template>
              </a-button>
            </a-tooltip>
            <a-tooltip
              :title="
                record.task.baseLocal
                  ? t('KeepUploadTask.sendOtherDisabled')
                  : taskNothingLeftToReseed(record.task)
                    ? t('KeepUploadTask.sendAllDone')
                    : t('KeepUploadTask.sendOtherTorrents')
              "
            >
              <a-button
                size="small"
                type="text"
                :loading="sendingOf(record.task.id) === 'other'"
                :disabled="
                  !!record.task.baseLocal || !!sendingOf(record.task.id) || taskNothingLeftToReseed(record.task)
                "
                @click="sendOtherTorrents(record.task)"
              >
                <template #icon>
                  <CopyOutlined />
                </template>
              </a-button>
            </a-tooltip>
            <a-tooltip
              :title="
                record.task.baseLocal
                  ? t('KeepUploadTask.sendReseedOne')
                  : taskNothingLeftToReseed(record.task)
                    ? t('KeepUploadTask.sendAllDone')
                    : t('KeepUploadTask.sendAllTorrents')
              "
            >
              <a-button
                size="small"
                type="text"
                :loading="sendingOf(record.task.id) === 'all'"
                :disabled="!!sendingOf(record.task.id) || taskNothingLeftToReseed(record.task)"
                @click="sendAllTorrents(record.task)"
              >
                <template #icon>
                  <DownloadOutlined />
                </template>
              </a-button>
            </a-tooltip>
            <!-- 「查其他站点有没有这条」：图标与「我的下载器」那一屏的扫描入口用同一个（ScanOutlined），
                 同一件事在两个页面不许各挑一颗glyph。它只查、不建任务。 -->
            <a-tooltip :title="t('KeepUploadTask.reseedScan.tip')">
              <a-button
                size="small"
                type="text"
                :loading="scanningId === record.task.id"
                :disabled="!!sendingOf(record.task.id) || !!scanningId"
                @click="openReseedScan(record.task)"
              >
                <template #icon>
                  <ScanOutlined />
                </template>
              </a-button>
            </a-tooltip>
            <a-tooltip :title="t('KeepUploadTask.copyLinks')">
              <a-button size="small" type="text" @click="copyLinksToClipboard(record.task)">
                <template #icon>
                  <LinkOutlined />
                </template>
              </a-button>
            </a-tooltip>
            <a-tooltip :title="t('common.remove')">
              <a-button danger size="small" type="primary" @click="deleteTask(record.task)">
                <template #icon>
                  <DeleteOutlined />
                </template>
              </a-button>
            </a-tooltip>
          </a-space>

          <!-- 条目行这一格两颗图标键：只发送 / 设为基准。
               他 2026-10-09：「应该还可以单独发送和单独换基准」；他 2026-10-10：「把文字换成图标吧，
               文字放在 popover 里面」—— 三个汉字在一格里会把整排撑成两行，而父行那 5 颗本来就是
               「图标 + 悬停说法」，这一格跟着同一套写法。
               原先还有第三颗「发送这一条并换它当基准」，用户 2026-10-20 要求删掉：
               「设为基准后就会自动发送」，两颗键的差别没了。
               图标不另造一套语义，按**同一列父行已有的**复用：DownloadOutlined 在那边就是「发到下载器」，
               NumberOutlined 在那边就是「基准」。
               按住不给点而不是藏起来：第一条本来就是基准（那种任务里 items[0] 就是基准）。
               ⚠️ `baseLocal` 那种任务这一颗**不是**没对象，而是走另一套语义（用户 2026-11-01 拍的方向）：
               它的基准不在 items 里，所以每一条都可以被提上去当新基准，第 0 条也不例外。 -->
          <a-space v-else :size="0">
            <a-tooltip :title="t('KeepUploadTask.sendThisOne')">
              <a-button
                size="small"
                type="text"
                :loading="sendingOf(record.task.id) === `one:${record.index}`"
                :disabled="!!sendingOf(record.task.id)"
                @click="sendOneOnly(record.task, record.index)"
              >
                <template #icon>
                  <DownloadOutlined />
                </template>
              </a-button>
            </a-tooltip>
            <a-tooltip
              :title="
                record.task.baseLocal ? t('KeepUploadTask.promoteBase.tip') : t('KeepUploadTask.setAsBaseTip')
              "
            >
              <a-button
                size="small"
                type="text"
                :loading="!!promotingBase[record.task.id]"
                :disabled="(record.index === 0 && !record.task.baseLocal) || !!sendingOf(record.task.id)"
                @click="
                  record.task.baseLocal
                    ? promoteItemToBase(record.task, record.index)
                    : setAsBaseTorrent(record.task, record.index)
                "
              >
                <template #icon>
                  <NumberOutlined />
                </template>
              </a-button>
            </a-tooltip>
          </a-space>
        </template>
      </template>

    </a-table>

    <!-- 空态用 a-empty 而不是 a-alert：a-alert 是「提示/警告」语义，
         这里要表达的是「暂无数据」，同项目其它三处（MediaServerEntity/Index.vue、
         MyClient/ClientStatusDialog.vue、SetDownloader/SiteFilterDialog.vue）都用 a-empty -->
    <a-empty v-if="!loading && tasks.length === 0" class="my-4" :description="t('KeepUploadTask.emptyNotice')" />
    </div>
  </div>

  <!-- 弹窗是 portal，不参与 .page 网格布局，所以挂在根级而不是 .page 直接子节点 ——
       后者会被排进隐式第三行、把面板那一行挤窄（同 MyData/Index.vue 的写法） -->
  <KeepUploadUsageDialog v-model="showUsageDialog" />
  <!-- 「移到哪个目录」那个框。它只收串，搬运与写回都在上面 `moveTaskToChosenPath` 里 ——
       判据与副作用都不在组件里，那样才进得了 Node 断言与反证。 -->
  <MoveTaskPathDialog
    v-model="moveDialog"
    :downloader-id="moveTargetTask?.downloadOptions.downloaderId ?? ''"
    :current-path="moveCurrentPath"
    :task-path="moveTargetTask?.downloadOptions.savePath ?? ''"
    @confirm="moveTaskToChosenPath"
  />
  <!-- 逐站真查那一屏（从「我的下载器」复用）：`queryOnly` 让它只给结论、不画一键辅种那排 -->
  <ReseedScanDialog
    v-model="scanDialog"
    :scopes="scanScopes"
    :downloader-ids="scanDownloaderIds"
    :usable-sites="scanUsableSites"
    :query-only="true"
    :resolved="scanResolved"
  />
</template>

<style scoped lang="scss">
.task-title {
  font-size: 14px;
  font-weight: 500;
}

/* 副标题与保存路径那两行要「比标题小一档、灰」。
   `.task-line` 挂在 <a-typography-text> 上，写成带 data-v 的选择器才抢得过 antd 的 `.ant-typography`
   （同特异度、cssinjs 运行时注入在后面）；标题/副标题那两格现在是自己包 div，不再需要这条，
   但保留同一个写法 —— 别改回挂 .text-grey / .text-body-small（那两条是全局原子类，抢不过组件样式）。 */
.task-subtitle,
.task-line {
  font-size: 12px;
  color: #6b7280;
}

/* 「保存路径」那一格第一行：路径文字 + 行尾那颗「移到哪个目录」。
   `min-width: 0` 两条都要：flex 子项默认按内容收缩，不给它 typography 就算不出可截断的宽度
   （于是长路径把那颗键顶到第二行），而 typography 自己不缩就整行溢出 220px 的列宽。 */
.path-line {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
}

.path-line .task-line {
  flex: 1 1 auto;
  min-width: 0;
}

/* 「目录不一致」那一格：这一行本来就是失败的来源，所以宁可把行撑高也要把两条路和两颗处置摆全。
   按钮是 link 档（表格行内没有实心键的位置），两颗各占一行 —— 220px 的列宽并排放不下中文标签，
   挤在一行会把标签截断成看不懂的半截。 */
.path-mismatch {
  margin-top: 4px;
}

.path-mismatch-text {
  color: #c36a00;
  font-size: 12px;
}

.path-mismatch-hint {
  font-size: 12px;
  color: #6b7280;
  overflow-wrap: anywhere;
}

.path-mismatch-actions {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
}

/* 标题浮层里的全文：换行铺开 + 宽度上限，同 TorrentTitleTd.vue 那一条（不设上限就是半屏一条长串）。
   overflow-wrap 是给种子标题里那种无空格长串用的。 */
.reveal-text {
  max-width: 480px;
  white-space: normal;
  overflow-wrap: anywhere;
}

/* 回查那一列悬停里的明细：一行一条，标题吃剩下宽度并截断（种子标题动辄上百字符，
   不截断会把浮层撑得比屏幕还宽），后面跟结论和下载器那边原样的状态串 */
.reseed-detail {
  max-width: 480px;
}

.reseed-detail-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 0;
}

/* 站点那一格「图标要居中」（他 2026-10-10 三个箭头指着展开子行那几颗）。
   根因不在图标自己：这一列是这张表的第一列，rc-table 把树形行的**缩进 span + 那颗 ＋/−** 也塞进了
   同一个 td（class `ant-table-cell-with-append`）。父行里 16 的按钮和 18 的图标还挤得下一行；
   子行多了 15 的缩进，图标就被顶到第二行 —— 于是 td 的 `vertical-align: middle` 居中的是
   「两行的整体」，图标看着比行中心低一截。截图量到子行低 12.0 CSS px（父行只低 2.0），
   台架在真 DOM 上量到 11.5 / 1.75，两个量具对得上。
   把展开那两件挪出正常流，图标就是这一格里唯一的内容，横竖都落在格中心；
   ＋/− 靠 absolute 钉回它本来所在的位置（格左沿），点击区域不变。
   不用 `expandable.expandIconColumnIndex` 挪走：antd 会先减 1，传 2 等于默认值（实测数字一字不差），
   传 3 又会把 ＋/− 塞进标题格 —— 标题那两行是块级 div，按钮会变成它们上面多出来的一行，整行被顶高。 */
.page-panel :deep(td.ant-table-cell-with-append) {
  position: relative;
}

.page-panel :deep(td.ant-table-cell-with-append .ant-table-row-indent),
.page-panel :deep(td.ant-table-cell-with-append .ant-table-row-expand-icon) {
  position: absolute;
  top: 50%;
  left: 8px;
  transform: translateY(-50%);
}

/* 那颗 ＋/− 自带 `margin: 2.5px 8px 0 0`：绝对定位之后 `top: 50%` 算的是外边距盒，
   那 2.5 就把按钮整体压低了一截（实测中心比格中心低 2.1px）。行内时的 margin-inline-end
   是用来跟图标留缝的，挪出正常流以后没意义，一并清掉。 */
.page-panel :deep(td.ant-table-cell-with-append .ant-table-row-expand-icon) {
  margin: 0;
}

/* 图标改成块级：行内 `<img>` 的 `vertical-align: middle` 是相对基线对齐的，量出来仍会低 1~2px
   （父行那 1.75 就是这么来的）；块级盒由 td 的 vertical-align 整体居中，才是真居中。 */
.page-panel :deep(td.ant-table-cell-with-append .site-favicon) {
  display: block;
  margin-inline: auto;
}

.reseed-detail-title {
  flex: 1 1 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
