/**
 * `src/options/noticeHost.ts` 的行为断言（2026-10-26 换 @zboson/ui 的通知卡片时新增，
 * 2026-12-26 起改为经官方 `noticeGroup` 单例推送，断言同步换成替身服务）。
 *
 * 钉的是三件事，每一件都对应一处「写错了不报错、只在界面上少东西」的形状：
 *  1. 同 id 再来一次必须是**替换** —— 实测组件的 `open()` 是 push（NoticeGroup.js:101），
 *     少了那一次 `remove()` 就会像旧版那样「四条并排堆着」；
 *  2. 没有明细时**不许**写 modalTitle / modalText —— 组件要求两个都非空才画那颗「详情」链接，
 *     只给一个就是一颗点了开不出东西的死键；
 *  3. 宿主还没挂上时要**响**，而不是静默把通知丢掉（官方单例此时 `open()` 返回 undefined）。
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NoticeGroupItem, NoticeGroupItemInput } from "@zboson/ui";

import { openNoticeCard } from "@/options/noticeHost.ts";

const fake = vi.hoisted(() => {
  const calls: Array<{ m: string; arg: string | NoticeGroupItemInput }> = [];
  let mounted = true;
  const open = vi.fn((config: NoticeGroupItemInput): NoticeGroupItem | undefined => {
    // 官方 service 在没挂载时是 `activeNoticeGroup?.open(config)` → 返回 undefined
    if (!mounted) return undefined;
    calls.push({ m: "open", arg: config });
    return { ...config, id: config.id ?? "x", message: config.message ?? "", type: config.type ?? "info", duration: config.duration ?? 5 };
  });
  const remove = vi.fn((id: string): void => {
    if (!mounted) return;
    calls.push({ m: "remove", arg: id });
  });
  return {
    calls,
    open,
    remove,
    setMounted(v: boolean) {
      mounted = v;
    },
    reset() {
      calls.length = 0;
      mounted = true;
      open.mockClear();
      remove.mockClear();
    },
  };
});

vi.mock("@zboson/ui", () => ({
  noticeGroup: {
    open: (config: NoticeGroupItemInput) => fake.open(config),
    remove: (id: string) => fake.remove(id),
    newNotice: () => undefined,
    removeNotification: () => {},
    clear: () => {},
  },
}));

const card = {
  id: "reseed-done",
  type: "success" as const,
  title: "辅种完成",
  message: "3 个任务",
};

afterEach(() => {
  fake.reset();
  vi.restoreAllMocks();
});

describe("通知卡片（经官方 noticeGroup 单例）", () => {
  it("同 id 先撤旧卡再开新卡（顺序反了就会叠着堆）", () => {
    openNoticeCard(card);
    expect(fake.calls.map((c) => c.m)).toEqual(["remove", "open"]);
    expect(fake.calls[0].arg).toBe("reseed-done");
  });

  it("id / type / title / message / duration 原样交给组件", () => {
    openNoticeCard({ ...card, duration: 8 });
    expect(fake.calls[1].arg).toMatchObject({ id: "reseed-done", type: "success", title: "辅种完成", message: "3 个任务", duration: 8 });
  });

  it("有明细：整段进详情弹窗，逐行用换行连起来", () => {
    openNoticeCard({ ...card, details: ["A 站 · 玩具总动员", "B 站 · 玩具总动员"] });
    const sent = fake.calls[1].arg as NoticeGroupItemInput;
    expect(sent.modalText).toBe("A 站 · 玩具总动员\nB 站 · 玩具总动员");
    expect(sent.modalTitle).toBe("辅种完成");
  });

  it("没明细：modalTitle 与 modalText 一个都不写（写了就是颗死键）", () => {
    openNoticeCard({ ...card, details: [] });
    const sent = fake.calls[1].arg as NoticeGroupItemInput;
    expect(sent.modalTitle).toBeUndefined();
    expect(sent.modalText).toBeUndefined();
  });

  it("「详情」那颗链接的文字由调用方给（组件默认值是硬编码中文）", () => {
    openNoticeCard({ ...card, details: ["A 站"], detailText: "Details" });
    expect((fake.calls[1].arg as NoticeGroupItemInput).detailText).toBe("Details");
  });

  it("宿主没挂上（官方单例 open 返回 undefined）：console.error 响一条，且不许抛异常打断调用方", () => {
    fake.setMounted(false);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => openNoticeCard(card)).not.toThrow();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(fake.calls).toEqual([]);
  });

  it("宿主卸载后（官方单例注销）同样不画、也要响", () => {
    fake.setMounted(false);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    openNoticeCard(card);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe("官方 noticeGroup 单例接线", () => {
  const readSrc = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8").replace(/\r\n/g, "\n");

  it("noticeHost 直接调官方的 noticeGroup，不再存外部传进来的宿主实例", () => {
    const src = readSrc("../../src/options/noticeHost.ts");
    expect(src).toContain("noticeGroup.open(");
    expect(src).not.toContain("setNoticeHost");
  });

  it("App.vue 只挂载一次 <a-notice-group />，不再把 ref 转交给别的模块", () => {
    const src = readSrc("../../src/entrypoints/options/App.vue");
    expect(src).toContain("<a-notice-group />");
    expect(src).not.toContain("noticeGroupRef");
    expect(src).not.toContain("setNoticeHost");
  });
});

/**
 * 上面第三条把明细折成**一串带换行的纯文本**交给组件，而组件就把它画成一个文本节点
 * （`@zboson/ui/dist/notice/Notice.js:129`），它自带的样式表对 `.ant-notice-modal-text`
 * 一条规则都没有 —— 浏览器默认 `white-space: normal` 会把那些换行折叠，四条明细并成一行。
 * 所以「明细分行」这件事由我方那份全局样式负责，这里钉住它还在：
 * 少这一条不报错、不进 vue-tsc，只在界面上变成一坨（台架 bench-notice2 实测到的就是这个）。
 */
describe("详情弹窗里的明细分行", () => {
  // 工作区换行符不是常量（core.autocrlf），按源码文本判的形状断言一律先归一化
  const css = readFileSync(fileURLToPath(new URL("../../src/entrypoints/options/style.css", import.meta.url)), "utf8").replace(/\r\n/g, "\n");
  const blockOf = (selector: string) => {
    const at = css.indexOf(`${selector} {`);
    return at < 0 ? "" : css.slice(at, css.indexOf("}", at));
  };

  it("全局样式给那一格开了保留换行", () => {
    expect(blockOf(".ant-notice-modal-text")).toContain("white-space: pre-wrap");
  });

  it("长种子名（没有空格的长串）也要能拆行，不许把弹窗顶出横向滚动", () => {
    expect(blockOf(".ant-notice-modal-text")).toContain("overflow-wrap: anywhere");
  });
});

/**
 * `showReseedNoticeCard` 取那句链接文字走的是 `tOutside("common.noticeDetail")` ——
 * 键名是运行时字符串，防线③那种「查字面 `t("…")`」的扫描看不见它，写错了界面直接画出键路径。
 * 所以在这里点名核对两侧都有这一句。
 */
describe("详情链接的文案", () => {
  const read = (f: string) => JSON.parse(readFileSync(fileURLToPath(new URL(f, import.meta.url)), "utf8"));
  const zh = read("../../src/locales/zh_CN.json");
  const en = read("../../src/locales/en.json");

  it("中英两侧都有 common.noticeDetail", () => {
    expect(zh.common.noticeDetail).toBe("详情");
    expect(en.common.noticeDetail).toBe("Details");
  });

  it("调用点确实在给这个键（不是又写死一份中文）", () => {
    const src = readFileSync(fileURLToPath(new URL("../../src/options/reseedNoticeCard.ts", import.meta.url)), "utf8").replace(/\r\n/g, "\n");
    expect(src).toContain('tOutside("common.noticeDetail")');
  });
});
