/**
 * 界面右上角那张「通知卡片」的调用入口。
 *
 * 2026-12-26 起改用 @zboson/ui 0.0.5 的官方全局单例 `noticeGroup`：App.vue 里那个
 * `<a-notice-group />` 挂载时自己注册为当前实例、卸载时自动注销，非组件模块直接调
 * `noticeGroup.open/remove` 即可，不用再像 0.0.5 之前那样由 App.vue 把 ref 转交进来。
 *
 * 这层封装仍然保留，只管 `noticeGroup` 自己不负责的两件事：
 *
 * 「同一类通知再来一次是替换、不是叠一张」：
 * 实测 0.0.5 `@zboson/ui/dist/notice-group/NoticeGroup.js:101` 的 `open()` 是**往列表里 push**
 * （只给缺 id 的补一个随机数），不像 `@v-c/notification` 的 `open` 按 `key` 原地换 ——
 * 所以这里先 `noticeGroup.remove(id)` 再 `open({ id })`，让旧的 `key: reseed-<kind>` 语义原样保留。
 *
 * 宿主还没挂上时要响：
 * 官方单例在没挂载时静默返回 undefined（`service.js` 里是 `activeNoticeGroup?.open(config)`），
 * 直接调会把通知悄悄丢掉；这里用 `open()` 的返回值判断有没有画出来，没有就 console.error 一声。
 *
 * 明细行走「详情」弹窗而不是卡片正文：实测 `dist/notice/Notice.js:118` 把 `message`
 * 画成**一个纯文本节点**（且 Notice 没有任何插槽，`SlotsType<Record<string, never>>`），
 * 多条明细在卡片里展不开，而组件本身留了 `modalTitle` / `modalText` 那一档。
 */
import { noticeGroup, type NoticeType } from "@zboson/ui";

/** 一张卡片：id 相同就覆盖上一张 */
export interface INoticeCard {
  id: string;
  type: NoticeType;
  title: string;
  message: string;
  /** 明细，逐条列在「详情」弹窗里；空数组等于不给详情链接 */
  details?: string[];
  /**
   * 「详情」那颗链接的文字。
   *
   * 必须我方给：组件里的默认值是**硬编码的中文**（实测 `dist/notice/Notice.js:91`
   * `props.detailText ?? "详情"`），它不吃 antd 的 locale —— 英文界面下界面上会漏出「详情」两个字
   * （台架 bench-notice2 的英文那一趟实测到的就是这个）。
   */
  detailText?: string;
  /**
   * 秒；0 = 不自动关。
   *
   * ⚠️ 传了它就等于绕开组件那颗「各类型停留时长」设置键 —— 实测
   * `dist/notice-group/NoticeGroup.js:98` 取的是 `config.duration ?? settings[...] ?? 5`，
   * 显式值排在最前。辅种那一条按「不许改动已验收过的 8 秒」显式给着，代价写在那页的注释里。
   */
  duration?: number;
}

export function openNoticeCard(card: INoticeCard): void {
  // 先撤同 id 的旧卡片，再开新的 —— 见文件头那条 open() 是 push 的实测
  noticeGroup.remove(card.id);
  const details = card.details ?? [];
  const opened = noticeGroup.open({
    id: card.id,
    type: card.type,
    title: card.title,
    message: card.message,
    duration: card.duration,
    // 两个字段都要非空，组件才画那颗「详情」链接（见 Notice 的 props 注释）
    modalTitle: details.length > 0 ? card.title : undefined,
    modalText: details.length > 0 ? details.join("\n") : undefined,
    detailText: card.detailText,
  });
  if (!opened) {
    // 走到这里说明有人在 App.vue 挂载之前（或卸载之后）发通知。官方单例此时静默吞掉调用，
    // 所以靠返回值兜住这一声。console.error 刻意不进本扩展那条日志闸门，这声是真能听见的 ——
    // 宁可乐出来，也不让一条通知静默丢掉。
    console.error("[PT-Assistant] 通知卡片宿主还没挂上，这条通知没画出来", card.id, card.title);
  }
}
