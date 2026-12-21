/**
 * 站内信批量删除：删得动、删完看得到结果。
 *
 * 2026-12-21 用户报「点击删除之后消息还在，不知道是没删除还是没刷新」。根因有两层：
 * 1. 经典 NexusPHP 的删除由**提交按钮**触发（PHP 判 `$_POST['delete']`），旧实现把
 *    `type=submit` 整类跳过，站点收到一张 200 的错误页，HTTP 层看不出失败；
 * 2. 界面把「POST 发出」当成功，随后重读也没核对那几条是否还在，删不掉也悄无声息。
 *
 * 没有 DOM 测试环境（vitest 跑 node），所以按本仓惯例用源码文本钉住这两处判据的形状。
 */
import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";

const read = (file: string) => readFileSync(file, "utf8").replace(/\r\n/g, "\n");

const nexus = read("packages/site/schemas/NexusPHP.ts");
const dialog = read("src/options/views/Overview/MyData/AllSiteMessagesDialog.vue");
const zh = JSON.parse(read("src/locales/zh_CN.json")) as {
  MyData: { allMessages: Record<string, string> };
};
const en = JSON.parse(read("src/locales/en.json")) as {
  MyData: { allMessages: Record<string, string> };
};

function slice(source: string, start: string, end: string) {
  const from = source.indexOf(start);
  expect(from, `锚点不存在：${start}`).toBeGreaterThan(-1);
  const to = source.indexOf(end, from);
  expect(to, `区间末尾不存在：${end}`).toBeGreaterThan(from);
  return source.slice(from, to);
}

const deleteMessagesBody = () =>
  slice(nexus, "public override async deleteMessages", "\n  }\n}");
const deleteSelectedBody = () =>
  slice(dialog, "async function deleteSelected", "async function openSitePage");

describe("NexusPHP.deleteMessages 必须把删除按钮带进 POST", () => {
  const body = deleteMessagesBody();

  it("识别表单里的提交按钮（input submit 与 button，缺省 type 的 button 也算）", () => {
    expect(body).toMatch(/Sizzle\("input\[type='submit'\], button", form\)/);
    expect(body).toMatch(/el\.tagName === "INPUT" \|\| \(el\.getAttribute\("type"\) \?\? "submit"\)\.toLowerCase\(\) === "submit"/);
  });

  it("删除按钮按 name/value/文字挑，且排除移至 / 标记已读", () => {
    expect(body).toMatch(/const deleteTriggerOf = \(form: HTMLFormElement\) =>/);
    expect(body).toMatch(/looksDelete\(el\) && !looksOtherAction\(el\)/);
  });

  it("提交循环里不再把 submit 整类跳过，只带上那一颗 deleteTrigger 的 name/value", () => {
    // 旧写法：`type === "submit" || type === "button" || ...` 一起 continue，删不掉就是这么来的
    expect(body).not.toMatch(/type === "submit" \|\| type === "button"/);
    expect(body).toMatch(/if \(type === "submit"\) \{\s*if \(input === deleteTrigger\) \{\s*body\.append\(name, input\.value \|\| "1"\);/);
    expect(body).toMatch(/if \(el\.tagName === "BUTTON"\) \{[\s\S]*?if \(el === deleteTrigger\)/);
    // 同表单里其他提交按钮（move / markread）不能带，带了站点会做错动作
    expect(body).toMatch(/if \(type === "button" \|\| type === "reset" \|\| type === "image"\) \{\s*continue;/);
  });

  it("表单选择也认得只有按钮才是动作开关的那种（隐藏 action=moveordel）", () => {
    expect(body).toMatch(/hiddenActionText/);
    expect(body).toMatch(/isDeleteForm[\s\S]*?deleteTriggerOf\(form\)/);
  });
});

describe("删完以重读后的信箱为准，并把结果说清楚", () => {
  const body = deleteSelectedBody();

  it("重读请求发出过的站，不再走会先清勾选的 afterBatch", () => {
    expect(body).toMatch(/await Promise\.all\(\[\.\.\.attempted\.keys\(\)\]\.map\(\(siteId\) => loadOne\(siteId\)\)\)/);
    expect(body).not.toMatch(/afterBatch\(/);
  });

  it("按重读结果区分「删掉 / 仍在 / 无法确认」，仍在的保留勾选", () => {
    expect(body).toMatch(/const present = new Set\(group\.messages\.map/);
    expect(body).toMatch(/const remaining = ids\.filter\(\(id\) => present\.has\(id\)\)/);
    expect(body).toMatch(/if \(!present\.has\(id\)\) \{\s*nextSelected\.delete\(keyOf\(siteId, id\)\);/);
    expect(body).toMatch(/unverifiedSites\.push\(siteName\)/);
  });

  it("四种结局各有文案，且常驻提示挂在工具栏下面", () => {
    for (const key of ["deleteDone", "deleteRemaining", "deleteUnverified", "deleteSkipped"]) {
      expect(body).toContain(`MyData.allMessages.${key}`);
      expect(zh.MyData.allMessages[key], `zh 缺 ${key}`).toBeTruthy();
      expect(en.MyData.allMessages[key], `en 缺 ${key}`).toBeTruthy();
    }
    expect(dialog).toMatch(/<a-alert[\s\S]*?v-if="deleteNotice"[\s\S]*?:message="deleteNotice\.text"/);
  });
});
