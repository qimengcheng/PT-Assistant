import axios, { type AxiosRequestConfig } from "axios";
import { stringify } from "urlencode";
import { toMerged } from "es-toolkit";
import { isEmpty } from "es-toolkit/compat";

import {
  getDownloader,
  getDownloaderMetaData,
  getRemoteTorrentFile,
  type CAddTorrentOptions,
  type CTorrent,
  type CTorrentFile,
  type CTorrentPeer,
  type CTorrentTracker,
  type TorrentClientStatus,
  type TorrentQueueDirection,
  type TorrentSpeedLimit,
} from "@ptd/downloader";
import type { ITorrent } from "@ptd/site";

import { onMessage, sendMessage } from "@/messages.ts";
import { clearLocalFingerprintIndex } from "./fingerprint.ts";
import { buildTorrentInfoForVerification } from "./torrentVerify.ts";
import type {
  IConfigPiniaStorageSchema,
  ITorrentDownloadMetadata,
  TTorrentDownloadKey,
  IDownloaderMetadata,
  IMetadataPiniaStorageSchema,
  TTorrentDownloadStatus,
  IDownloadTorrentOption,
  IDownloadTorrentResult,
  AugmentedRequired,
} from "@/shared/types.ts";

import { logger } from "./logger.ts";
import { getSiteInstance } from "./site.ts";
import { ptdIndexDb } from "../adapter/indexdb.ts";
import { extStore } from "@/storage.ts";

type TLocalDownloadOption = AugmentedRequired<IDownloadTorrentOption, "downloadId" | "localDownloadMethod">;
type TRemoteDownloadOption = AugmentedRequired<
  IDownloadTorrentOption,
  "downloadId" | "downloaderId" | "addTorrentOptions"
>;

export async function getDownloaderConfig(downloaderId: string) {
  const metadataStore = (await extStore.getItem("metadata")) as IMetadataPiniaStorageSchema;
  return metadataStore?.downloaders?.[downloaderId] ?? ({} as IDownloaderMetadata);
}

type DownloaderInstance = Awaited<ReturnType<typeof getDownloader>>;

const downloaderInstanceCache = new Map<string, { configKey: string; instance: DownloaderInstance }>();

function getDownloaderConfigKey(config: IDownloaderMetadata): string {
  const { id, type, address, username, password, timeout } = config;
  return JSON.stringify({ id, type, address, username, password, timeout });
}

export async function getDownloaderInstance(downloaderId: string): Promise<DownloaderInstance | null> {
  const downloaderConfig = await getDownloaderConfig(downloaderId);
  if (!downloaderConfig.id) return null;

  const configKey = getDownloaderConfigKey(downloaderConfig);
  const cached = downloaderInstanceCache.get(downloaderId);
  if (cached && cached.configKey === configKey) {
    return cached.instance;
  }

  const instance = await getDownloader(downloaderConfig);
  downloaderInstanceCache.set(downloaderId, { configKey, instance });
  return instance;
}

onMessage("getDownloaderConfig", async ({ data: downloaderId }) => await getDownloaderConfig(downloaderId));

onMessage("getDownloaderList", async () => {
  const metadata = (await extStore.getItem("metadata")) as IMetadataPiniaStorageSchema;
  const downloaders = metadata?.downloaders ?? {};
  return Object.entries(downloaders).map(([id, config]) => ({
    id,
    name: config.name ?? "",
    type: config.type ?? "",
    enabled: config.enabled ?? false,
    address: config.address ?? "",
  }));
});

onMessage("getDownloaderVersion", async ({ data: downloaderId }) => {
  let downloaderVersion = "unknown";

  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    downloaderVersion = await downloaderInstance.getClientVersion();
  }

  return downloaderVersion;
});

onMessage("getDownloaderStatus", async ({ data: downloaderId }) => {
  let downloaderStatus: TorrentClientStatus = { dlSpeed: 0, upSpeed: 0, dlData: 0, upData: 0 };

  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    downloaderStatus = await downloaderInstance.getClientStatus();
  }

  return downloaderStatus;
});

export async function getTorrentDownloadLink(torrent: ITorrent) {
  const site = await getSiteInstance<"public">(torrent.site);
  return await site.getTorrentDownloadLink(torrent);
}

onMessage("getTorrentDownloadLink", async ({ data: torrent }) => await getTorrentDownloadLink(torrent));

export async function getTorrentInfoForVerification(torrent: ITorrent) {
  const downloadUrl = await getTorrentDownloadLink(torrent);
  const siteInstance = await getSiteInstance<"public">(torrent.site);

  const downloadRequestConfig = await siteInstance.getTorrentDownloadRequestConfig(torrent);
  downloadRequestConfig.url = downloadUrl;
  downloadRequestConfig.responseType = "arraybuffer";

  const parsedTorrent = await getRemoteTorrentFile(downloadRequestConfig);
  // 三层指纹怎么算、rootName 用哪一个，都在 torrentVerify.ts（那一份能直接跑断言，见那里的注释）
  return await buildTorrentInfoForVerification(parsedTorrent, torrent);
}

onMessage("getTorrentInfoForVerification", async ({ data: torrent }) => await getTorrentInfoForVerification(torrent));

onMessage("getClientTorrents", async ({ data: downloaderId }) => {
  let downloaderTorrents: CTorrent[] = [];
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    downloaderTorrents = await downloaderInstance.getAllTorrents();
  }
  return downloaderTorrents;
});

onMessage("getClientTorrentTrackers", async ({ data: { downloaderId, torrent } }) => {
  let downloaderTrackers: string[] = [];
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    downloaderTrackers = await downloaderInstance.getTorrentTrackers(torrent);
  }
  return downloaderTrackers;
});

// 下载器能力元数据（feature 声明）
onMessage("getDownloaderMetaData", async ({ data: downloaderId }) => {
  const downloaderConfig = await getDownloaderConfig(downloaderId);
  if (!downloaderConfig.type) {
    return undefined;
  }
  return await getDownloaderMetaData(downloaderConfig.type);
});

// 文件列表
onMessage("getClientTorrentFiles", async ({ data: { downloaderId, torrent } }) => {
  let files: CTorrentFile[] = [];
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    files = await downloaderInstance.getTorrentFiles(torrent);
  }
  return files;
});

// 文件优先级/选择
onMessage("setClientTorrentFilePriority", async ({ data: { downloaderId, torrent, selections } }) => {
  let result = false;
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    result = await downloaderInstance.setTorrentFilePriority(torrent, selections);
  }
  return result;
});

// peer 列表
onMessage("getClientTorrentPeers", async ({ data: { downloaderId, torrent } }) => {
  let peers: CTorrentPeer[] = [];
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    peers = await downloaderInstance.getTorrentPeers(torrent);
  }
  return peers;
});

// tracker 列表（带状态）
onMessage("getClientTorrentTrackersDetail", async ({ data: { downloaderId, torrent } }) => {
  let trackers: CTorrentTracker[] = [];
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    trackers = await downloaderInstance.getTorrentTrackersDetail(torrent);
  }
  return trackers;
});

// 新增 tracker
onMessage("addClientTorrentTracker", async ({ data: { downloaderId, torrent, url } }) => {
  let result = false;
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    result = await downloaderInstance.addTorrentTracker(torrent, url);
  }
  return result;
});

// 删除 tracker
onMessage("removeClientTorrentTracker", async ({ data: { downloaderId, torrent, url } }) => {
  let result = false;
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    result = await downloaderInstance.removeTorrentTracker(torrent, url);
  }
  return result;
});

onMessage("deleteClientTorrent", async ({ data: { downloaderId, id, removeData } }) => {
  let deleteStatus: boolean = false;
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    deleteStatus = await downloaderInstance.removeTorrent(id, removeData ?? false);
  }
  if (deleteStatus) {
    /**
     * 删掉了种子，就要让那份**本地指纹索引**作废 —— 它是辅种检测弹窗里「本地已有」的唯一来路，
     * 而那份索引在 IndexedDB 里存了 30 分钟、原先**没有任何失效触发点**（`clearLocalFingerprintIndex`
     * 这条消息接口全仓零个发送方）。不作费的后果不是「晚 30 分钟」而是**永久**：已删的那条会被继续
     * 列成「本地已有」、被选中、被写进任务的 `baseLocal.hash`，而任务上那条 hash 此后再也刷不回来
     * （`refreshBaseLocalPaths` 在下载器里找不到它就静默跳过），界面上挂着一句基于旧快照的
     * 「目录不一致」，发送闸一直按着（用户 2026-11-01：「建任务的时候缓存就是错的」）。
     *
     * 收口选在这里而不是各调用点：这是所有删除路径的必经之处（「我的下载器」逐条删与「移除已完成」、
     * 辅种任务那颗「删旧基准」都走这一条消息）。
     *
     * 清整台而不只摘这一条，是因为消息里递的是 `CTorrent.id` —— 各家含义不同（qBittorrent 恰好
     * 等于 infoHash，Transmission 是数字 gid），拿它去对索引里的 `hash` 会静默摘不掉。
     * 代价可控：这里只删 IndexedDB 那一行，重建是**下次读时惰性发生**的，所以「移除已完成」连删
     * 两百条也只是两百次小删除，不会打出两百趟 O(n) 的文件清单。
     *
     * ⚠️ 这一句与 `fingerprint.ts` 之间是**函数级循环**（那边 import 本文件的
     * `getDownloaderInstance`）。两边都只在运行时调用、模块顶层不互相取值，所以安全；
     * 别为了"消掉循环引用"把这一句挪回各调用点 —— 那正是它当初漏掉的原因。
     */
    await clearLocalFingerprintIndex(downloaderId);
  }
  return deleteStatus;
});

onMessage("pauseClientTorrent", async ({ data: { downloaderId, id } }) => {
  let pauseStatus: boolean = false;
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    pauseStatus = await downloaderInstance.pauseTorrent(id);
  }

  return pauseStatus;
});

onMessage("resumeClientTorrent", async ({ data: { downloaderId, id } }) => {
  let resumeStatus: boolean = false;
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    resumeStatus = await downloaderInstance.resumeTorrent(id);
  }

  return resumeStatus;
});

onMessage("recheckClientTorrent", async ({ data: { downloaderId, id } }) => {
  let recheckStatus: boolean = false;
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    recheckStatus = await downloaderInstance.recheckTorrent(id);
  }

  return recheckStatus;
});

onMessage("moveClientTorrentInQueue", async ({ data: { downloaderId, id, direction } }) => {
  let moveStatus: boolean = false;
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    moveStatus = await downloaderInstance.moveTorrentInQueue(id, direction as TorrentQueueDirection);
  }

  return moveStatus;
});

onMessage("setClientTorrentSpeedLimit", async ({ data: { downloaderId, id, limits } }) => {
  let limitStatus: boolean = false;
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    limitStatus = await downloaderInstance.setTorrentSpeedLimit(id, limits as TorrentSpeedLimit);
  }

  return limitStatus;
});

onMessage("setClientTorrentLabel", async ({ data: { downloaderId, id, label } }) => {
  let labelStatus: boolean = false;
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    labelStatus = await downloaderInstance.setTorrentLabel(id, label);
  }

  return labelStatus;
});

// false 只表示**这台客户端没有这个能力**（基类默认实现）；请求失败走抛错，与上面那条同口径
onMessage("addClientTorrentTags", async ({ data: { downloaderId, id, tags } }) => {
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (!downloaderInstance) return false;

  return await downloaderInstance.addTorrentTags(id, tags);
});

// 返回 false 只表示**这台客户端没有这个能力**（各驱动的默认实现）；
// 请求本身失败（没连上、被拒）走的是抛错，调用方分得清这两种，提示的措辞也不一样。
onMessage("setClientTorrentLocation", async ({ data: { downloaderId, id, location } }) => {
  let moveStatus: boolean = false;
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (downloaderInstance) {
    moveStatus = await downloaderInstance.setTorrentLocation(id, location);
  }

  return moveStatus;
});

// 分类表：拿不到（这台没有分类概念 / 没连上）一律回 null，调用方按「判不出」处理。
// 它存在的理由见 `src/shared/reseedPath.ts` —— `category:电影` 不是目录，不能拿去比也不能搬。
onMessage("getClientTorrentCategories", async ({ data: downloaderId }) => {
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (!downloaderInstance) return null;
  try {
    return await downloaderInstance.getClientCategories();
  } catch (e) {
    console.error("[offscreen] 获取下载器分类失败：", e);
    return null;
  }
});

// 默认下载目录：拿不到一律回 null（同分类表那条），调用方按「留空走 autoTMM」兜底。
onMessage("getClientDefaultSavePath", async ({ data: downloaderId }) => {
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (!downloaderInstance) return null;
  try {
    return await downloaderInstance.getClientDefaultSavePath();
  } catch (e) {
    console.error("[offscreen] 获取下载器默认目录失败：", e);
    return null;
  }
});

/**
 * 新建分类。这里**不**像上面那条一样把失败吞成 null/false：那是一条只读判据，拿不到就按
 * 「判不出」走；而这是用户点了一下要看到结果的动作 —— 没连上、被下载器拒掉都必须把原因带回去，
 * 否则界面只能说「没建成」，用户只能自己去下载器里猜。
 * 回 false 只表示这台客户端没有分类概念（基类默认实现），那是一句能说的实话。
 */
onMessage("createTorrentCategory", async ({ data: { downloaderId, name, savePath } }) => {
  const downloaderInstance = await getDownloaderInstance(downloaderId);
  if (!downloaderInstance) throw new Error("downloader-unavailable");
  return await downloaderInstance.createClientCategory(name, savePath);
});

function buildDownloadHistory(downloadOption: IDownloadTorrentOption): ITorrentDownloadMetadata {
  const { torrent = {}, downloaderId = "local" } = downloadOption;
  return {
    ...downloadOption,
    siteId: torrent.site ?? "unknown",
    torrentId: torrent.id ?? "unknown",
    downloaderId,
    title: torrent.title ?? "unknown",
    subTitle: torrent.subTitle,
    url: torrent.url,
    link: torrent.link,
    downloadAt: +Date.now(),
    downloadStatus: "pending",
    // 发起方式在这一处归一化，而不是逐个调用点去补：界面上点出来的那几处（搜索页、站点页按钮、
    // 右键菜单、辅种任务页、下载历史的重新下载）都不声明自己，唯一声明的是后台自动辅种。
    // 落在这里还有一层作用：新记录一定带值，界面那个「未记录」就只剩一个含义 —— v0.103.0 之前的存量。
    trigger: downloadOption.trigger ?? "manual",
  } as ITorrentDownloadMetadata;
}

const lastSiteDownloadAt = new Map<string, number>();

async function isAllowedSaveDownloadHistory(): Promise<boolean> {
  const configStoreRaw = (await extStore.getItem("config")) as IConfigPiniaStorageSchema;
  return configStoreRaw?.download?.saveDownloadHistory ?? true;
}

async function downloadTorrent(downloadOption: IDownloadTorrentOption) {
  const configStoreRaw = (await extStore.getItem("config")) as IConfigPiniaStorageSchema;

  // 0. 解析传来的下载参数
  const { torrent, downloaderId = "local", addTorrentOptions = {} as CAddTorrentOptions } = downloadOption;
  const isDownloadToLocalFile: boolean = downloaderId === "local"; // 如果前端没有传入下载器的id，则认为下载为本地文件

  // 1. 生成下载历史
  let downloadId = downloadOption.downloadId!;
  if (typeof downloadOption.downloadId === "undefined") {
    const downloadHistory = buildDownloadHistory(downloadOption);
    downloadOption.downloadId = downloadId = await setDownloadHistory(downloadHistory);
  }
  logger({ msg: `生成种子下载任务 #${downloadOption.downloadId}`, data: downloadOption });
  // 这一次「pending」是要写进下载历史的（有副作用），但它的返回值没人读 ——
  // 下面进 try 之后马上被 "downloading" 覆盖，所以只调用、不接返回值。
  await setDownloadStatus(downloadId!, "pending");
  let downloadStatus: TTorrentDownloadStatus;
  let errorMessage: string | undefined;

  // 2. 构建下载链接的请求配置
  let downloadRequestConfig: AxiosRequestConfig = { url: torrent.link, method: "GET", timeout: 30e3 };
  let siteInstance: Awaited<ReturnType<typeof getSiteInstance<"public">>>;

  if (torrent.site) {
    // 生成站点，并检查站点下载间隔，如果触及到站点下载间隔，则将下载任务放入到 alarms 中等待
    siteInstance = await getSiteInstance<"public">(torrent.site);

    if (
      siteInstance.downloadInterval > 0 &&
      // 允许本地下载时忽略站点设置中的下载间隔
      !(isDownloadToLocalFile && configStoreRaw?.download?.ignoreSiteDownloadIntervalWhenLocalDownload)
    ) {
      const leftInterval =
        siteInstance.downloadInterval * 1000 - (new Date().getTime() - (lastSiteDownloadAt.get(torrent.site) ?? 0));

      if (leftInterval > 0) {
        logger({ msg: `站点 ${torrent.site} 的下载间隔未到，等待中…` });
        sendMessage("reDownloadTorrent", { ...downloadOption, downloadId, leftInterval }).catch();
        return {
          downloadId,
          downloadStatus: await setDownloadStatus(downloadId, "pending"),
        } as IDownloadTorrentResult;
      }

      lastSiteDownloadAt.set(torrent.site, new Date().getTime());
    }

    // 添加站点配置的上传速度限制
    if (!isDownloadToLocalFile && (siteInstance.userConfig?.uploadSpeedLimit ?? 0) > 0) {
      addTorrentOptions.uploadSpeedLimit = siteInstance.userConfig.uploadSpeedLimit;
    }

    downloadRequestConfig = toMerged(
      downloadRequestConfig,
      await siteInstance.getTorrentDownloadRequestConfig(torrent as ITorrent),
    );
  }
  await patchDownloadHistory(downloadId!, { downloadRequestConfig }).catch(); // 存储下载请求配置，方便后续调试

  try {
    downloadStatus = await setDownloadStatus(downloadId, "downloading");
    if (isDownloadToLocalFile) {
      // 本地下载
      downloadOption.localDownloadMethod ??= configStoreRaw?.download?.localDownloadMethod ?? "web";
      const localResult = await downloadTorrentToLocalFile(
        downloadOption as TLocalDownloadOption,
        downloadRequestConfig,
      );
      downloadStatus = localResult.downloadStatus;
      errorMessage = localResult.errorMessage;
    } else {
      // 远程推送
      addTorrentOptions.localDownload ??= true; // 默认开启本地中转选项（如果传递进来的没有 localDownload 值的话）
      if (!(configStoreRaw?.download?.allowDirectSendToClient ?? false)) {
        addTorrentOptions.localDownload = true; // 如果不允许直接发送到下载器，则将本地中转选项强行设置为 true
      }
      downloadOption.addTorrentOptions = addTorrentOptions;
      const remoteResult = await downloadTorrentToRemote(
        downloadOption as TRemoteDownloadOption,
        downloadRequestConfig,
      );
      downloadStatus = remoteResult.downloadStatus;
      errorMessage = remoteResult.errorMessage;
    }
  } catch (e) {
    downloadStatus = "failed";
    errorMessage = getErrorMessage(e);
  }

  await setDownloadStatus(downloadId, downloadStatus);
  if (errorMessage) {
    // 将失败原因写入下载历史，方便在下载历史页面定位问题（见 issue #1430）
    await patchDownloadHistory(downloadId, { errorMessage }).catch(() => {
      logger({ msg: `下载任务 #${downloadId} 的错误信息没能存下` });
    });
  }
  return { downloadId, downloadStatus, errorMessage } as IDownloadTorrentResult;
}

onMessage("downloadTorrent", async ({ data: downloadOption }) => await downloadTorrent(downloadOption));

async function downloadTorrentToLocalFile(
  downloadOption: TLocalDownloadOption,
  downloadRequestConfig: AxiosRequestConfig,
): Promise<Pick<IDownloadTorrentResult, "downloadStatus" | "errorMessage">> {
  const { torrent, downloadId } = downloadOption;
  let { localDownloadMethod = "web" } = downloadOption;
  let downloadStatus: TTorrentDownloadStatus = "downloading";
  let errorMessage: string | undefined;

  const downloadUri = axios.getUri(downloadRequestConfig); // 组装 baseURL, url, params
  const {
    method: downloadMethod = "GET",
    data: downloadData = {},
    headers: downloadHeaders = {} as Record<string, string>,
  } = downloadRequestConfig;

  // 如果设置为 web 方法，且没有 headers 的情况，直接使用 window.open 方法
  if (localDownloadMethod === "web") {
    if (downloadMethod.toUpperCase() === "GET" && isEmpty(downloadHeaders)) {
      logger({ msg: `用 web 方式下载种子文件：${downloadUri}` });
      // ⚠️ 这一段跑在 offscreen 的**隐藏文档**里，弹窗基本必被拦，window.open 返回 null。
      // 原先不看返回值就标 completed —— 用户那边什么都没下，下载历史却是「已完成」。
      // 拿不到窗口就回落 extension（走 chrome.downloads），别假装成功。
      const opened = window.open(downloadUri, "_blank");
      if (opened) {
        return { downloadStatus: await setDownloadStatus(downloadId, "completed"), errorMessage };
      }
      logger({ msg: "弹窗被 offscreen 文档拦下，回落到 extension 方式" });
      localDownloadMethod = "extension";
    } else {
      localDownloadMethod = "extension"; // 如果是不能直接使用 window.open 方法的情况，直接使用 extension 方法
    }
  }

  // 如果设置为 browser，直接使用 chrome.downloads 方法
  // （别和下面的 "extension" 混了 —— 那条分支才是走 chrome.tabs + SW 代理）
  if (localDownloadMethod === "browser" && ["GET", "POST"].includes(downloadMethod.toUpperCase())) {
    try {
      // 将 AxiosRequestConfig 转换为 chrome.downloads.DownloadOptions， 我们在这里只考虑 method, body, headers
      const downloadOptions: chrome.downloads.DownloadOptions = {
        url: downloadUri,
        conflictAction: "uniquify",
        method: downloadMethod.toUpperCase() as "GET" | "POST",
      };

      if (downloadMethod.toUpperCase() === "POST" && !isEmpty(downloadData ?? {})) {
        downloadOptions.body = stringify(downloadData);
      }

      if (!isEmpty(downloadHeaders)) {
        downloadOptions.headers = Object.entries(downloadHeaders).map(([name, value]) => ({ name, value }));
      }

      logger({ msg: `用浏览器方式下载种子文件：${downloadUri}`, data: downloadOptions });
      await sendMessage("downloadFile", downloadOptions);
      return { downloadStatus: await setDownloadStatus(downloadId, "completed"), errorMessage };
    } catch (e) {
      localDownloadMethod = "extension"; // 如果下载失败，直接使用 extension 方法（怎么可能？）
    }
  } else {
    localDownloadMethod = "extension"; // 如果还是不能使用的情况（怎么可能？），则直接使用 extension 方法
  }

  // 如果设置为 extension，其次考虑使用 getRemoteTorrentFile 转为 Blob 再调用 chrome.downloads
  if (localDownloadMethod === "extension") {
    try {
      logger({ msg: `用 extension 方式下载种子文件：${downloadUri}`, data: downloadRequestConfig });

      const torrentInstance = await getRemoteTorrentFile(downloadRequestConfig);
      const torrentUrl = URL.createObjectURL(torrentInstance.metadata.blob());
      let filename = torrentInstance.name;
      if (filename === "1.torrent") {
        // 如果文件名是缺省的 1.torrent，那么使用种子属性中的站点名和标题作为文件名
        filename = `[${torrent.site}] ${torrent.title}.torrent`;
      }

      await sendMessage("downloadFile", { url: torrentUrl, filename, conflictAction: "uniquify" });
      downloadStatus = await setDownloadStatus(downloadId, "completed");
      URL.revokeObjectURL(torrentUrl);
    } catch (e) {
      downloadStatus = await setDownloadStatus(downloadId, "failed");
      errorMessage = getErrorMessage(e);
    }
  }

  return { downloadStatus, errorMessage };
}

async function downloadTorrentToRemote(
  downloadOption: TRemoteDownloadOption,
  downloadRequestConfig: AxiosRequestConfig,
): Promise<Pick<IDownloadTorrentResult, "downloadStatus" | "errorMessage">> {
  const { torrent, downloaderId, addTorrentOptions, downloadId } = downloadOption;
  let downloadStatus: TTorrentDownloadStatus = "failed"; // 远程推送默认失败状态
  let errorMessage: string | undefined;

  const downloaderConfig = await getDownloaderConfig(downloaderId);
  if (downloaderConfig.id && downloaderConfig.enabled) {
    const downloaderInstance = await getDownloaderInstance(downloaderId);
    if (!downloaderInstance) {
      return { downloadStatus, errorMessage: `Downloader not found: ${downloaderId}` };
    }
    if (addTorrentOptions.localDownload) {
      addTorrentOptions.localDownloadOption = downloadRequestConfig;
    }

    // 这一条是给日志用的袋子：addTorrentResult 拿到之后还会再塞进来一项，所以按袋子声明
    const loggerData: Record<string, unknown> = { torrent, downloaderId, downloadRequestConfig, addTorrentOptions };
    try {
      logger({ msg: "把种子交给下载器", data: loggerData });
      const addTorrentResult = await downloaderInstance.addTorrent(downloadRequestConfig.url!, addTorrentOptions);
      loggerData.addTorrentResult = addTorrentResult;
      if (addTorrentResult?.success === true) {
        logger({ msg: "已成功把种子加入下载器", data: loggerData });
        downloadStatus = "completed";
      } else {
        loggerData.error = getErrorMessage(addTorrentResult?.message || "Downloader rejected the torrent");
        logger({ msg: "把种子加入下载器失败", data: loggerData });
        errorMessage = getErrorMessage(addTorrentResult?.message || "Downloader rejected the torrent");
      }
      patchDownloadHistory(downloadId, { addTorrentResult }).catch(); // 存储添加种子结果，方便后续调试
    } catch (e) {
      // 把真正捕获到的错误也写进日志详情：原先只记了「把种子交给下载器」那份入参，
      // 报错那一条的详情里看不到原因（用户 2027-01-02 只能看到一个笼统的「报错」）。
      // 站点取种失败已在 `getRemoteTorrentFile` 里标了「从站点获取种子文件失败：」前缀。
      const errorText = getErrorMessage(e);
      loggerData.error = errorText;
      logger({ msg: "把种子加入下载器时报错", data: loggerData });
      errorMessage = errorText;
    }
  } else {
    errorMessage = `Downloader is missing or disabled: ${downloaderId}`;
  }

  return { downloadStatus, errorMessage };
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

export async function getDownloadHistory() {
  return await (await ptdIndexDb()).getAll("download_history");
}

onMessage("getDownloadHistory", getDownloadHistory);

export async function getDownloadHistoryById(downloadId: TTorrentDownloadKey) {
  return await (await ptdIndexDb()).get("download_history", downloadId);
}

onMessage("getDownloadHistoryById", async ({ data: downloadId }) => (await getDownloadHistoryById(downloadId))!);

export async function setDownloadHistory(data: ITorrentDownloadMetadata) {
  const allowedSave = await isAllowedSaveDownloadHistory();
  return allowedSave ? await (await ptdIndexDb()).put("download_history", data) : 0;
}

export async function patchDownloadHistory(downloadId: TTorrentDownloadKey, data: Partial<ITorrentDownloadMetadata>) {
  const allowedSave = await isAllowedSaveDownloadHistory();
  const downloadHistory = await getDownloadHistoryById(downloadId);
  if (allowedSave && downloadHistory) {
    await setDownloadHistory({ ...downloadHistory, ...data });
  }
}

async function setDownloadStatus(
  downloadId: TTorrentDownloadKey,
  downloadStatus: TTorrentDownloadStatus,
): Promise<TTorrentDownloadStatus> {
  await patchDownloadHistory(downloadId, { downloadStatus }).catch();
  return downloadStatus;
}

// SW 侧 alarms.ts 在「种子冷却重推」失败时发这条消息，之前只有 messages.ts 的声明与
// 两处调用、没有任何处理器 —— 消息发出去石沉大海，下载历史永远停在 pending。
// 声明里这条消息的返回是 void（调用方也不取返回值），所以不回传 status
onMessage("setDownloadHistoryStatus", async ({ data: { downloadId, status } }) => {
  await setDownloadStatus(downloadId, status);
});

export async function deleteDownloadHistoryById(downloadId: TTorrentDownloadKey) {
  return await (await ptdIndexDb()).delete("download_history", downloadId);
}

onMessage("deleteDownloadHistoryById", async ({ data: downloadId }) => await deleteDownloadHistoryById(downloadId));

export async function clearDownloadHistory() {
  return await (await ptdIndexDb()).clear("download_history");
}

onMessage("clearDownloadHistory", clearDownloadHistory);
