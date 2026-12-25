<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { useI18n } from "vue-i18n";
import {
  BranchesOutlined,
  CloudDownloadOutlined,
  CopyOutlined,
  DownloadOutlined,
  SaveOutlined,
} from "@zboson/icons";

import { sendMessage } from "@/messages.ts";
import type { ISearchResultTorrent } from "@/shared/types.ts";
import { useRuntimeStore } from "@/options/stores/runtime.ts";
import { useMetadataStore } from "@/options/stores/metadata.ts";

import SentToDownloaderDialog from "@/options/components/SentToDownloaderDialog/Index.vue";
import KeepUploadDialog from "./KeepUploadDialog.vue";

const {
  torrentItems,
  density = "default",
  showKeepUploadBtn = true,
  keepUploadTorrentItems,
  keepUploadTooltip,
} = defineProps<{
  torrentItems: ISearchResultTorrent[];
  density?: "compact" | "default";
  showKeepUploadBtn?: boolean;
  /**
   * 点辅种按钮时交给 `KeepUploadDialog` 的种子列表；不传 = 用 `torrentItems`（工具条多选那条路）。
   *
   * 行内按钮要传的是「这一行 + 同尺寸其他行」的整组（`utils/reseed.ts`），而**不能**直接改
   * `torrentItems` —— 同一份列表还供着下载 / 复制链接 / 本地存盘那几颗按钮，改了它们会一次
   * 发出去一整组。
   */
  keepUploadTorrentItems?: ISearchResultTorrent[];
  /** 辅种按钮的悬停文案；不传 = 默认「辅种检测」（行内按钮会带出匹配条数） */
  keepUploadTooltip?: string;
}>();

/** 辅种按钮实际要打开的选中集：单行入口是整组同尺寸种子，工具条入口是当前勾选 */
const { t } = useI18n();
const reseedItems = computed(() => keepUploadTorrentItems ?? torrentItems);
const reseedTooltip = computed(() => keepUploadTooltip || t("SearchEntity.KeepUploadDialog.keepUpload"));

/** antd 的 size 取值为 small / middle / large，没有 Vuetify 的 "default" */
const btnSize = computed(() => {
  return density === "compact" ? "small" : "middle";
});

const metadataStore = useMetadataStore();
const runtimeStore = useRuntimeStore();

async function getTorrentDownloadLinks() {
  const downloadUrls = [];

  for (const torrent of torrentItems) {
    const downloadUrl = await sendMessage("getTorrentDownloadLink", torrent);
    sendMessage("logger", { msg: `种子 ${torrent} 的下载链接：${downloadUrl}` }).catch();
    downloadUrls.push({ torrent, downloadUrl });
  }

  return downloadUrls;
}

const copyTorrentDownloadLinkBtnStatus = ref(false);
async function copyTorrentDownloadLink() {
  copyTorrentDownloadLinkBtnStatus.value = true;
  const downloadUrls = await getTorrentDownloadLinks();
  try {
    await navigator.clipboard.writeText(
      downloadUrls
        .map((x) => x.downloadUrl)
        .join("\n")
        .trim(),
    );
    runtimeStore.showSnakebar(t("SearchEntity.ActionTd.copyLinkSuccess"), { color: "success" });
  } catch (e) {
    runtimeStore.showSnakebar(t("SearchEntity.ActionTd.copyLinkFailed"), { color: "error" });
  }

  copyTorrentDownloadLinkBtnStatus.value = false;
}

const localDlTorrentDownloadLinkBtnStatus = ref(false);
async function localDlTorrentDownloadLink() {
  localDlTorrentDownloadLinkBtnStatus.value = true;
  await Promise.allSettled(
    torrentItems.map((torrent) => sendMessage("downloadTorrent", { torrent, downloaderId: "local" })),
  );
  localDlTorrentDownloadLinkBtnStatus.value = false;
}

const showDownloadClientDialog = ref(false);
const isDefaultSend = ref(false);

function sendToDownloader(defaultDownload = false) {
  isDefaultSend.value = defaultDownload;
  showDownloadClientDialog.value = true;
}

const showKeepUploadDialog = ref(false);
/**
 * 弹窗按需挂载：搜索页每一行都有一份 ActionTd，直接常驻 `KeepUploadDialog`（庞大、内含表格与
 * 下载器候选）会让 50 行×50 份实例在打开列表时就建好。这里第一次点击才挂，之后保留实例。
 *
 * 挂载和打开必须分两拍（先 nextTick 再置 open）：弹窗的初始化挂在 `watch(showDialog)`
 * （不带 immediate）上，创建时 open 已经是 true 的话 watcher 一次都不会触发 ——
 * QuickFilterNotice 里那段同款注释记的就是这个坑。
 */
const keepUploadMounted = ref(false);
const dialogTorrentItems = ref<ISearchResultTorrent[]>([]);

async function openKeepUploadDialog() {
  // 点的那一刻快照：搜索结果是一站一站陆续回包的，弹窗开着时换输入会让基准/候选对不上账
  dialogTorrentItems.value = [...reseedItems.value];
  if (!keepUploadMounted.value) {
    keepUploadMounted.value = true;
    await nextTick();
  }
  showKeepUploadDialog.value = true;
}
</script>

<template>
  <!-- v-btn-group variant="text" → a-space-compact（一组贴合排列的按钮） -->
  <!-- 纯图标按钮统一用 a-tooltip 包裹：antd Button 没有 title prop，写 :title 只会
       透传到原生 button，与本项目其余页面（MyClient/Index.vue 等）的 a-tooltip 风格不一致。 -->
  <a-space-compact :size="btnSize" class="table-action">
    <a-tooltip v-if="metadataStore.defaultDownloader?.id" :title="t('SearchEntity.ActionTd.sendToDefault')">
      <a-button
        :disabled="torrentItems.length == 0"
        type="text"
        @click="() => sendToDownloader(true)"
      >
        <template #icon><DownloadOutlined /></template>
      </a-button>
    </a-tooltip>

    <!-- 下载到服务器 -->
    <a-tooltip :title="t('SearchEntity.ActionTd.sendToDownloader')">
      <a-button
        :disabled="torrentItems.length == 0"
        type="text"
        @click="() => sendToDownloader()"
      >
        <template #icon><CloudDownloadOutlined /></template>
      </a-button>
    </a-tooltip>
    <!-- 复制下载链接 -->
    <a-tooltip :title="t('SearchEntity.ActionTd.copyLink')">
      <a-button
        :disabled="torrentItems.length == 0"
        :loading="copyTorrentDownloadLinkBtnStatus"
        type="text"
        @click="() => copyTorrentDownloadLink()"
      >
        <template #icon><CopyOutlined /></template>
      </a-button>
    </a-tooltip>
    <!-- 下载种子文件到本地 -->
    <a-tooltip :title="t('SearchEntity.ActionTd.localDownload')">
      <a-button
        :disabled="torrentItems.length == 0"
        :loading="localDlTorrentDownloadLinkBtnStatus"
        type="text"
        @click="() => localDlTorrentDownloadLink()"
      >
        <template #icon><SaveOutlined /></template>
      </a-button>
    </a-tooltip>
    <!-- 辅种检测。原先要勾中 ≥2 条才点得动，因为基准取的是列表里第一条；
         现在 1 条也能进 —— 那种情形是「下载器早就下完了，只要再挂这一站」，
         基准改从下载器的本地索引里挑（见 KeepUploadDialog 的 isSingleMode 那一档） -->
    <a-tooltip :title="reseedTooltip">
      <a-button
        v-if="showKeepUploadBtn"
        :disabled="reseedItems.length < 1"
        type="text"
        @click="openKeepUploadDialog"
      >
        <template #icon><BranchesOutlined /></template>
      </a-button>
    </a-tooltip>
  </a-space-compact>

  <!-- 在点击发送到远程服务器时，弹出选择下载器及其他自定义选项 -->
  <SentToDownloaderDialog
    v-model="showDownloadClientDialog"
    :torrent-items="torrentItems"
    :is-default-send="isDefaultSend"
  />

  <!-- 辅种检测对话框 -->
  <KeepUploadDialog
    v-if="showKeepUploadBtn && keepUploadMounted"
    v-model="showKeepUploadDialog"
    :torrent-items="dialogTorrentItems"
  />
</template>

<style scoped lang="scss"></style>
