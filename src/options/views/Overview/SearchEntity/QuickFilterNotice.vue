<script setup lang="ts">
import { computed, ref } from "vue";
import { useI18n } from "vue-i18n";
import { useBreakpoint } from "@zboson/ui";
import { AimOutlined, BranchesOutlined, CheckCircleFilled, GlobalOutlined, HddOutlined, UnorderedListOutlined } from "@zboson/icons";

import { useConfigStore } from "@/options/stores/config.ts";
import { formatSize } from "@/options/utils.ts";
import { findAllReseedGroups, type IReseedGroup } from "@/shared/bestReseed.ts";
import type { ISearchResultTorrent } from "@/shared/types/storages/runtime.ts";

import { tableCustomFilter } from "./utils/filter.ts";
import { planHorizontalWheel } from "./utils/horizontalWheel.ts";
import { searchReseedGroupAround, searchReseedSizeKey } from "./utils/reseed.ts";

import SiteName from "@/options/components/SiteName.vue";
import SiteFavicon from "@/options/components/SiteFavicon/Index.vue";
import KeepUploadDialog from "./KeepUploadDialog.vue";
import ReseedGroupDialog from "./ReseedGroupDialog.vue";

const { selectedTorrents, allTorrents } = defineProps<{
  selectedTorrents: ISearchResultTorrent[];
  /** 当前这一份结果（已过筛选器、含没翻页看到的），「最佳辅种」按整份算 */
  allTorrents: ISearchResultTorrent[];
}>();

const { t } = useI18n();
const configStore = useConfigStore();
const emit = defineEmits<{ locate: [rows: ISearchResultTorrent[]] }>();

/**
 * useBreakpoint() 返回的是**单个 Ref**，其 .value 上挂着 { xs, sm, md, lg, xl, ... }。
 * Vuetify 的 display.smAndDown 表示「比 lg 窄」，这里用 !lg 近似同一断点。
 */
const screens = useBreakpoint();
const smAndDown = computed(() => !screens.value?.lg);

const { advanceFilterDictRef, advanceItemPropsRef, updateTableFilterValueFn } = tableCustomFilter;

const selectedSite = ref<string>("");

// 优化后的选中种子信息计算：直接基于选中对象计算
const selectedTorrentsInfo = computed(() => {
  const selectedObjects = selectedTorrents;
  const count = selectedObjects.length;

  // 如果没有选中任何项，直接返回
  if (count === 0) {
    return { count: 0, totalSize: 0 };
  }

  // 直接计算选中对象的总大小，避免遍历查找
  const totalSize = selectedObjects.reduce((sum, torrent) => sum + (torrent.size || 0), 0);

  return {
    count,
    totalSize,
  };
});

/**
 * 这批结果里所有可辅种的一档一档（判据、以及为什么按「大小那一列显示成什么」分档，都在
 * src/shared/bestReseed.ts）。传进去的 `sizeKey` **就是列表里那一格用的同一个 `formatSize`**，
 * 所以这条不变量是构造上成立的：两行的大小写得一样，就会被算进同一档。
 * 排第一的就是那颗 chip。没有任何一档被 ≥2 站共有时是空数组，chip 和「更多」都不出。
 */
const reseedGroups = computed(() => findAllReseedGroups(allTorrents, searchReseedSizeKey));
const bestGroup = computed(() => reseedGroups.value[0] ?? null);

/**
 * 勾中**恰好一条**时，以这一条为基准的同尺寸整组（基准排第一，其余是列表里同尺寸的站）。
 *
 * 和上面那颗「最佳辅种」不是一回事：那颗按「站点数最多」挑档，不一定是你勾的这一条所在的档；
 * 这一颗听用户的 —— 勾哪条就下哪条，哪怕那一档只有单站收录、或站点数不是最多。
 * 判据与 sizeKey 都走 `utils/reseed.ts`（行内那颗按钮也走同一份），两处不会给出两种结果。
 * 没有同伴时仍返回 [所选那一条]，chip 照出、文案换成单条说法（不写「同尺寸 0 条」）。
 */
const selectedReseedItems = computed(() => {
  if (selectedTorrents.length !== 1) return null;
  const picked = selectedTorrents[0];
  if (!picked) return null;
  return searchReseedGroupAround(allTorrents, picked);
});
const selectedReseedPeerCount = computed(() => Math.max(0, (selectedReseedItems.value?.length ?? 0) - 1));

const showBestReseedDialog = ref(false);
const showReseedGroupDialog = ref(false);
/**
 * 点的那一刻把这一批快照下来再交给弹窗。搜索结果是一个站点一个站点陆续回包的，
 * 直接绑 bestGroup.items 会让弹窗**开着的时候**换列表 —— 那个弹窗的基准选择、
 * 指纹比对都是在打开时算的，中途换输入不会重算，只会对不上账。
 * 「更多」那一屏同理，所以它吃的是打开那一刻的组列表，不是活算的 computed。
 */
const reseedDialogItems = ref<ISearchResultTorrent[]>([]);
const pickedGroups = ref<IReseedGroup<ISearchResultTorrent>[]>([]);

/** chip 与「更多」里挑中的那一组，走的是同一条路：选好种子 → 开辅种检测 */
function useReseedGroup(group: IReseedGroup<ISearchResultTorrent> | null | undefined) {
  if (!group) return;
  reseedDialogItems.value = [...group.items];
  showReseedGroupDialog.value = false;
  showBestReseedDialog.value = true;
}

/** 勾选一条那颗 chip：把「基准 + 同尺寸其余」这一组交给同一个辅种弹窗 */
function openSelectedReseedDialog() {
  if (!selectedReseedItems.value) return;
  reseedDialogItems.value = [...selectedReseedItems.value];
  showBestReseedDialog.value = true;
}

function openBestReseedDialog() {
  useReseedGroup(bestGroup.value);
}

/**
 * 那颗定位图标：把这一组在列表里的位置找出来。排序、翻页、滚动都住在页面那一层
 * （只有它拿着 a-table 和分页状态），这里只递出「要跳到的是哪几行」——
 * 递的是快照，理由与上面开弹窗那条一样：结果是一条一条陆续回包的。
 */
function locateBestGroup() {
  if (bestGroup.value) emit("locate", [...bestGroup.value.items]);
}

function openReseedGroupDialog() {
  pickedGroups.value = reseedGroups.value.map((group) => ({ ...group, items: [...group.items] }));
  showReseedGroupDialog.value = true;
}

function clearSiteFilter() {
  selectedSite.value = ""; // 清除站点过滤器
  advanceFilterDictRef.value.site.required = [];
  advanceFilterDictRef.value.site.exclude = [];
  updateTableFilterValueFn();
}

function updateQuickSiteFilter() {
  advanceFilterDictRef.value.site.required = [selectedSite.value];
  advanceFilterDictRef.value.site.exclude = [];
  updateTableFilterValueFn();
}

/**
 * v-chip-group(filter + mandatory) 在 antd 里没有等价物，改为可横向滚动的 a-tag 行：
 * 选中项用实心 tag 表示，点任意一个站点即快速筛选该站点。
 *
 * 2026-10-07 复核过 a-checkable-tag-group 这条退路（旧注释写的「渲染不了站点图标 + 站点名」
 * 不准确，别按它下结论）：它的 options[].label 是走 CheckableTag 默认插槽渲染的，塞 VNode
 * 可以带图标。真正不用它的原因是另一条 —— 未选中态是 `background-color: transparent` +
 * `border-color: transparent`（tag/style/index.js 的 `&-checkable`），在这块淡蓝 alert 上
 * 看着就是一行裸文字，不像可点的 chip。
 *
 * ⚠️ 一颗 chip 的整包内容必须是**一个**子节点（下面统一包 `.chip-inner`）。
 * dist/tag/index.js 取的是 `filterEmpty(slots?.default?.())[0]` —— 图标和站名并列成两颗
 * 子节点时，站名被静默丢掉，这一排从平移过来就一直只剩图标（台架 .tmp-build/bench-chips
 * 量到 chip 的 textContent 是空串、childElementCount=1）。和 a-alert / a-select 不读默认
 * 插槽是同一族，见 AGENTS §3.4。
 */
function selectSite(siteId: string) {
  selectedSite.value = siteId;
  updateQuickSiteFilter();
}

/**
 * 滚轮横向滚这一排 chip —— 判据在 `./utils/horizontalWheel.ts`（那里断言了「什么时候不接管」
 * 那三条边界）。这里只做两件事：把算出来的 scrollLeft 写回去，以及**真的接管了**才 preventDefault。
 *
 * 监听挂在普通 div 上（不是 window / document / body），Chrome 那条 wheel 默认 passive 的干预
 * 不适用，所以 preventDefault 有效。
 */
function scrollSiteRowOnWheel(event: WheelEvent) {
  const el = event.currentTarget as HTMLElement | null;
  if (!el) return;
  const next = planHorizontalWheel(el, { deltaX: event.deltaX, deltaY: event.deltaY, deltaMode: event.deltaMode });
  if (next === null) return;
  el.scrollLeft = next;
  event.preventDefault();
}
</script>

<template>
  <a-alert type="info" class="px-2 py-1 mb-0">
    <template #message>
      <div class="d-flex align-center">
        <!-- 站点筛选器 -->
        <template v-if="configStore.searchEntity.quickSiteFilter">
          <!-- "全部"选项 -->
          <a-tag
            class="chip chip_limit_width chip_white"
            :class="{ chip_content_hidden_fix: smAndDown }"
            @click.stop="clearSiteFilter"
          >
            <span class="chip-inner">
              <GlobalOutlined />
              {{ smAndDown ? "" : t("SearchEntity.siteFilter.all") }}
            </span>
          </a-tag>

          <!-- 分站点选项（可横向滚动，对应 v-chip-group 的 scroll-to-active + show-arrows） -->
          <div class="site-filter-scroll d-flex flex-nowrap align-center" @wheel="scrollSiteRowOnWheel">
            <a-tag
              v-for="siteId in advanceItemPropsRef.site"
              :key="siteId"
              :color="siteId === selectedSite ? 'blue' : undefined"
              :variant="siteId === selectedSite ? 'solid' : 'outlined'"
              :class="['chip', { chip_white: siteId !== selectedSite }]"
              @click.stop="selectSite(siteId)"
            >
              <span class="chip-inner">
                <SiteFavicon :site-id="siteId" :size="14" />
                <SiteName :site-id="siteId" tag="span" />
              </span>
            </a-tag>
          </div>
        </template>

        <!-- 最佳辅种：这批结果里被最多站点共有的那一份，点一下直接开辅种检测，
             要辅种哪几条由判据选好（不重排、不要求用户先勾）。 -->
        <template v-if="bestGroup">
          <a-divider orientation="vertical" class="mx-2" />
          <!-- 定位：同一份数据那几条散在几十行里（大小相同的那些就是它们），这颗把它们找出来 ——
               没按大小排序时先按大小排、翻到它们所在那一页、滚进视野。
               单独一颗而不并进右边那颗 chip：那颗点下去是开辅种检测，两件事不该共用一个点击区。 -->
          <a-tooltip :title="t('SearchEntity.bestReseed.locate')">
            <span class="locate-btn" @click="locateBestGroup">
              <AimOutlined />
            </span>
          </a-tooltip>
          <a-tooltip :title="t('SearchEntity.bestReseed.tip')">
            <a-tag class="chip chip_limit_width" color="green" @click.stop="openBestReseedDialog">
              <span class="chip-inner">
                <BranchesOutlined />
                {{ t("SearchEntity.bestReseed.hint", { size: formatSize(bestGroup.size), count: bestGroup.siteCount }) }}
              </span>
            </a-tag>
          </a-tooltip>
          <!-- 「更多」：chip 那一档往往也是最大的一档（全集 2160p），想换小一档得能看见其余每一档。
               只有一档可挑时这颗不出（没有可挑的，摆一颗开了个空列表是纯噪音）。
               样式跟站点 chip 同族（白底描边）而不是 a-button：这一排的高度由 chip 定，
               默认档按钮 32px 会把整条提示撑高。 -->
          <a-tooltip v-if="reseedGroups.length > 1" :title="t('SearchEntity.reseedGroups.tip', { count: reseedGroups.length })">
            <a-tag class="chip chip_limit_width chip_white" @click.stop="openReseedGroupDialog">
              <span class="chip-inner">
                <UnorderedListOutlined />
                {{ t("SearchEntity.reseedGroups.button") }}
              </span>
            </a-tag>
          </a-tooltip>
        </template>

        <!-- 勾中一条：以所选那条为基准，把本列表里同尺寸的其他站一并带进辅种检测。
             与旁边「最佳辅种」并列而不是替代它 —— 那颗按站点数挑档，这颗按你勾的那条走。
             没有同伴时也出，文案退回单条说法（相当于原先单条辅种那条路）。 -->
        <template v-if="selectedReseedItems">
          <a-divider orientation="vertical" class="mx-2" />
          <a-tooltip :title="t('SearchEntity.singleReseed.tip')">
            <a-tag class="chip chip_limit_width chip_selected_reseed" @click.stop="openSelectedReseedDialog">
              <span class="chip-inner">
                <BranchesOutlined />
                {{
                  selectedReseedPeerCount > 0
                    ? t("SearchEntity.singleReseed.chip", { count: selectedReseedPeerCount })
                    : t("SearchEntity.singleReseed.chipSolo")
                }}
              </span>
            </a-tag>
          </a-tooltip>
        </template>

        <div class="flex-1-1-0" />

        <!-- 挂在上面那一排里、不与 a-alert 并列，是为了保住**单根**：Index.vue 用
             `class="site-filter-notice"` 引这个组件，模板一旦变成双根 fragment，那个 class
             就无处可挂、被 Vue 静默丢掉。Modal 自己 portal 到 body，不参与这一排的 flex。
             ⚠️ 这里**不许**加 `v-if="reseedDialogItems.length"`：那个弹窗的全部初始化挂在
             `watch(showDialog)`（不带 immediate）上，而 items 和 open 是同一拍置的 ——
             挂上去时 showDialog 已经是 true，watcher 一次都不触发，候选表永远是空的
             （台架 .tmp-build/bench-bestreseed 第一版就是这么抓到的）。这里只这一份，常驻即可。 -->
        <KeepUploadDialog v-model="showBestReseedDialog" :torrent-items="reseedDialogItems" />

        <!-- 「更多」挑中一组 = 把 chip 那一批换成这一组，之后开的是上面同一个辅种检测弹窗。
             这一颗**可以**挂 v-if（它的数据是 props 到了才渲染的表格，没有挂在 watch(打开标志) 上的初始化），
             但没必要：不挂也不多花一分钱。 -->
        <ReseedGroupDialog v-model="showReseedGroupDialog" :groups="pickedGroups" @pick="useReseedGroup" />

        <!-- 选中种子信息条 -->
        <a-divider orientation="vertical" class="mx-2" />
        <!-- 这里原本给 a-tag 传了 `bordered` 属性，已删。结论不变（换 variant 走官方路线），
             但「渲染层完全忽略」这个说法不准确：@zboson/ui 0.0.2 的 Tag 确实声明了
             bordered?: boolean（无 @deprecated），hooks/useColor.js:16 真读它，语义是**降级**
             —— bordered === false 时强制把 variant 压成 filled（默认值是 true）。
             也就是说它只能「取消描边」，永远造不出描边；
             真正切换实心/描边的是 variant="solid" / variant="outlined"，已按它改写。 -->
        <a-tag class="my-2 chip chip_limit_width" color="blue">
          <!-- 同样必须是**一个**子节点：这里原先五颗并列（图标 / 条数 / 分隔线 / 图标 / 大小），
               a-tag 只渲染第一颗，界面上就只剩一个对勾，条数和大小整个静默丢掉。 -->
          <span class="chip-inner">
            <CheckCircleFilled />
            {{
              smAndDown
                ? selectedTorrentsInfo.count
                : t("SearchEntity.index.selectedTorrents", [selectedTorrentsInfo.count])
            }}
            <a-divider orientation="vertical" class="mx-2" />
            <HddOutlined />
            {{ formatSize(selectedTorrentsInfo.totalSize) }}
          </span>
        </a-tag>
      </div>
    </template>
  </a-alert>
</template>

<style lang="scss" scoped>
.chip_limit_width {
  min-width: fit-content;
}

/**
 * 未选中的 chip 换白底：antd 的灰底（台架实测 .ant-tag-filled 算出 rgb(245,245,245)）落在
 * a-alert 的淡蓝底上很脏（用户 2026-10-07 指的就是这块）。Tag 的 API 给不出「白底深字」：
 * color="#fff" 走 filled 分支时 useColor 把文字也刷成传入色（白底白字），走 solid 分支时
 * 文字固定 colorTextLightSolid（也是白）；components.Tag.defaultBg 能改，但会连带整棵子树里
 * 所有 tag。所以按实测强度写这一条：scoped 后是 .chip_white.ant-tag[data-v-…] (0,3,0)，
 * 压过 cssinjs 运行时注入的 .css-var-….ant-tag (0,2,0) —— 不靠文档顺序，也不用 !important。
 */
.chip_white.ant-tag {
  background-color: #fff;
}

/**
 * 「以所选为基准辅种」这颗：浅蓝底 + 蓝描边 + 蓝字，读起来是可点击的主操作，
 * 又不会和旁边实心蓝的「已选 N 条」抢。选择器强度与 `.chip_white.ant-tag` 同档
 * （scoped 后 0,3,0），压过运行时注入的 `.css-var-*.ant-tag` (0,2,0)。
 */
.chip_selected_reseed.ant-tag {
  background-color: #f0f7ff;
  border-color: #91caff;
  color: #0958d9;
  font-weight: 600;
}

.site-filter-scroll {
  overflow-x: auto;
  /* 这一条的滚动条不许占布局。全局那条 `scrollbar-width: thin`（style.css）是**经典**滚动条，
     要真吃掉 10px 高：chip 一多到溢出，这一格就被顶高 10px，而父级是 align-center 的 flex ——
     行变高之后外面那几颗（「全部站点」/「已选中 N 条」）跟着居中到新的行中线，里面这排还贴在顶部，
     台架 .tmp-build/bench-chips 实测差 **5.2px**（正好半个滚动条），界面表现就是他报的
     「满了之后这块会往上偏移，没有水平对齐」。改成不画轨道、只保留可滚：
     右边那颗被切一半的 chip 已经是「还有更多」的提示，不靠这条 10px 的轨道说话。
     ⚠️ 当时那句「滚轮照旧」不成立 —— 浏览器不会把 deltaY 折成横滚，普通滚轮只走纵向，
     能横滚的一直只有「Shift + 滚轮」和触控板横向手势。滚轮这一条是后来由
     `scrollSiteRowOnWheel` 接上 deltaY 才真的有的。
     两套写法都给，与 style.css 那条同口径（老 Chrome / Edge 只认伪元素那条）。 */
  scrollbar-width: none;
  /* chip 之间原先靠每颗自带 mr-1（4px），「全部」那颗没有 → 两颗零间距贴边。
     改成容器给 gap，颗颗同缝，也不再有人多出 4px（那条 mb-1 还会把整排顶高 2px，见下）。 */
  gap: 4px;
  margin-inline-start: 8px;
  /* 不需要再补 min-width:0：flex item 的 min-width:auto 只对**非滚动容器**才等于内容宽，
     这一条自己有 overflow-x:auto，规范里那个 auto 已经折成 0。台架 600px 容器实测：
     提示条 scrollWidth == clientWidth（574，零溢出），超出部分由这一条自己横滚（462 > 289）。 */
}

.site-filter-scroll::-webkit-scrollbar {
  width: 0;
  height: 0;
}

/**
 * 一颗 chip 的整包内容（图标 + 文字）。四条都是台架 .tmp-build/bench-chips 逐条量出来的，
 * 每条对应一种「把它撤掉就复现」的坏形状：
 * 1. 整包必须是**一个**子节点 —— a-tag 的默认插槽取的是 `filterEmpty(…)[0]`，两颗并列时
 *    第二颗被静默丢掉（这一排从 Vuetify 平移过来就一直只剩图标：chip 的 childElementCount=1、
 *    textContent 是空串）。右边那颗「已选中 N 条 · 大小」同理，原先五颗并列只剩一个对勾。
 * 2. `display:flex + align-items:center`：退回 inline 排列时，图标盒中心比站名盒中心低 **2.3px**
 *    （就是「里面的图标没垂直居中」）；加了这两条之后 6 颗 chip 的差全是 **0px**。
 * 3. `height: 14px`：不钉的话每颗的内容盒高跟着自己最高的那个孩子走，实测三种 10 / 11.7 / 14，
 *    top 也差 ~2px —— 一排 chip 的盒子不同位，看着就是歪的。钉死后 8 颗全是 `20.9+14`。
 * 4. `vertical-align: middle`：inline-flex 的基线由它第一个 flex 子项给，而图标（块化的替换元素）
 *    的基线是它的**下沿**，于是 14px 那颗整体被抬起来，chip 高会分成 19.6 与 20.8 两种。
 *    ⚠️ 2026-11-14 起这条只在**回退路径**上有效：`.chip.ant-tag` 已改成 flex 容器，
 *    flex item 上的 vertical-align 不参与布局（居中改由 tag 的 align-items:center 负责，见下）。
 *    留着不删，是为了 tag 万一被改回 inline-block 时不会连这条一起复发。
 */
.chip-inner {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 14px;
  vertical-align: middle;
}

/**
 * chip 本体：不许带上下外边距（父级是 align-center 的 flex，单侧 mb-1 会让这一排比左边那颗高 2px）。
 *
 * 2026-11-14 修「这一行的文字都没垂直居中」：a-tag 是 `display:inline-block` +
 * `line-height: tagLineHeight`（12px × 1.5714 ≈ 18.86px），而它唯一的子节点 `.chip-inner`
 * 用 `vertical-align:middle` 对齐的是**父基线 + x-height/2**，不是 tag 行盒的几何中心。
 * Chrome 台架（真实 tag 的复合样式）量到内容心比 tag 心低 **1.58px**，上留白 5 / 下留白 1.84；
 * 用户截图按墨迹量是偏下约 2.5px（中文墨心 ≈ 行盒心，量级与方向都对得上）。
 * 把 tag 改成 flex 容器后，子项由 `align-items:center` 居中，flex item 上的 vertical-align
 * 不再参与布局，台架偏移归零（上/下留白各 3.4）。
 *
 * `min-height` 是留住原来的高度：flex 容器不再被 line-height 撑开，只按 14px 内容 + 2px 边框
 * 算会塌到 16px，整排 chip 矮一截（台架 B 实测 20.84 → 16）。21px 是
 * `12px × 1.5714 + 2px 边框 ≈ 20.86` 取整，居中由 align-items 保证，不依赖这个值精确。
 */
.chip.ant-tag {
  display: inline-flex;
  align-items: center;
  min-height: 21px;
  margin-block: 0;
}

/**
 * 那颗定位图标。高度钉成 14px 与右边 chip 的内容盒同档（`.chip-inner` 那条实测），
 * 不然它按自己的行盒算高，这一排里会比旁边的图标高/低一两像素。
 * 颜色一律继承（不写死）：这颗落在淡蓝的 alert 上，图标要跟正文同色才够对比度。
 */
.locate-btn {
  display: inline-flex;
  align-items: center;
  height: 14px;
  margin-inline-end: 4px;
  cursor: pointer;
}

/**
 * 在窄屏下，「全部站点」这一项的文字内容被隐藏（见模板中的 smAndDown），
 * 只剩一颗图标，这里把它压紧，避免图标两侧留白过大。
 * （原先这条还顺手清了 `.ant-tag-icon` 的外边距 —— 那颗是 a-tag 的 icon 插槽产生的，
 * 现在内容统一包在 .chip-inner 里、不再走 icon 插槽，那条已经是死规则，删掉。）
 */
.chip_content_hidden_fix {
  padding: 0 5px !important;
}

/**
 * a-alert 的内容统一渲染在 .ant-alert-title 里（默认字重 500），
 * 而这里原本是 v-alert 的默认插槽（常规字重），还原成常规字重。
 */
:deep(.ant-alert-title) {
  font-weight: 400;
}
</style>
