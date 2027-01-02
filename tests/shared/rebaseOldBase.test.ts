/**
 * 「换基准时原基准那条要不要从下载器删掉」的判据（用户 2026-10-20）。
 *
 * 这一族是**删东西**的那一族，所以误删与漏删要各摆一遍：
 * 漏删的代价是「下载器里多留一条」，误删的代价是「把一条正在做种的种子停了」—— 不对称，
 * 所以判据里那五档「不删」每一条都要有用例钉住，而不是只钉「removed」那一条。
 */
import { describe, expect, it } from "vitest";

import { readFileSync } from "node:fs";

import {
  REBASE_TO_TTL_MS,
  decideOldBaseRemoval,
  isRebaseInFlight,
  planPendingOldBaseRemoval,
  rebaseTargetHash,
} from "@/shared/rebaseOldBase.ts";

type Input = Parameters<typeof decideOldBaseRemoval<string>>[0];

const base = {
  oldHash: "aa",
  newHash: "bb",
  sameInTask: 0,
  sameInOtherTasks: 0,
  downloaderEntries: [
    { hash: "aa", id: "id-aa" },
    { hash: "bb", id: "id-bb" },
  ],
};
/** 只看落在哪一档；要拿 id 的用例自己直接调那一个函数 */
const decide = (over: Partial<Input> = {}) => decideOldBaseRemoval<string>({ ...base, ...over }).outcome;

describe("该删的那一档", () => {
  it("原基准确实在下载器里、也没有别人挂着 → 删", () => {
    expect(decide()).toBe("removed");
  });

  it("删那一步要用的 id 由判据一起交回来，且是下载器报的那个（Aria2 的 id 是数字 gid，不是 infoHash）", () => {
    expect(decideOldBaseRemoval<string>(base)).toEqual({ outcome: "removed", id: "id-aa" });
    expect(decideOldBaseRemoval({ ...base, downloaderEntries: [{ hash: "aa", id: 70123 }] })).toEqual({
      outcome: "removed",
      id: 70123,
    });
  });

  it("hash 大小写不同也算同一条（下载器报的是小写，任务里存的原样）", () => {
    expect(decide({ oldHash: "AA", downloaderEntries: [{ hash: "aa", id: "id-aa" }] })).toBe("removed");
    expect(decide({ downloaderEntries: [{ hash: "AA", id: "id-aa" }] })).toBe("removed");
  });

  it("下载器条目没报 infoHash 时算「没有这一条」，不许拿它的 id 顶上（撞上了就删错那条）", () => {
    expect(decide({ downloaderEntries: [{ id: "aa" }] })).toBe("notFound");
    expect(decide({ downloaderEntries: [{ id: "id-x" }] })).toBe("notFound");
  });
});

describe("不许删的那几档，各说清一个原因", () => {
  it("任务里没记 infoHash → 没对象，不是失败", () => {
    expect(decide({ oldHash: "" })).toBe("noHash");
    expect(decide({ oldHash: undefined })).toBe("noHash");
  });

  it("新旧是同一条 → 删下去就是把刚发出去的那条删掉", () => {
    expect(decide({ newHash: "AA" })).toBe("sameAsNew");
  });

  it("同一条还被本任务别的行挂着 → 那一行还在做种，停了它没人负责", () => {
    expect(decide({ sameInTask: 1 })).toBe("shared");
  });

  it("同一条还被别的任务挂着 → 那是别人的基准，不许顺手停掉", () => {
    expect(decide({ sameInOtherTasks: 1 })).toBe("shared");
  });

  it("下载器连不上（拿不到列表）→ 报「没删掉」而不是「删掉了」", () => {
    expect(decide({ downloaderEntries: null })).toBe("unreachable");
  });

  it("下载器里没有这一条 → 本来就不用删", () => {
    expect(decide({ downloaderEntries: [{ hash: "bb", id: "id-bb" }] })).toBe("notFound");
  });

  it("列表为空数组与连不上是两档，不许并成一条", () => {
    expect(decide({ downloaderEntries: [] })).toBe("notFound");
    expect(decide({ downloaderEntries: null })).toBe("unreachable");
  });
});

describe("档位之间的先后", () => {
  it("没记 hash 时不看后面任何一项（否则会把「没对象」报成「连不上」）", () => {
    expect(decide({ oldHash: "", downloaderEntries: null, sameInTask: 3 })).toBe("noHash");
  });

  it("「新旧同一条」排在「被别人挂着」之前 —— 这一档说的是它自己，不是别人", () => {
    expect(decide({ newHash: "aa", sameInTask: 1, downloaderEntries: null })).toBe("sameAsNew");
  });

  it("「被别人挂着」排在查列表之前 —— 连不上时也不许把该停的停掉", () => {
    expect(decide({ sameInOtherTasks: 1, downloaderEntries: null })).toBe("shared");
  });
});

/**
 * 模板那一侧的形状（vitest 是 node 环境，DOM 里没有组件可渲染，只能按源码文本验）。
 * 这几条都是「改回去不报错、不进 vue-tsc，只在界面上表现为做错了事」的东西。
 */
describe("辅种任务页的模板与调用顺序", () => {
  const sfc = readFileSync(
    new URL("../../src/options/views/Overview/KeepUploadTask/Index.vue", import.meta.url),
    "utf8",
  );

  it("「站点」那一列的图标外面包了一层悬停浮层，说的是站点名", () => {
    const cell = /<template v-if="column\.key === 'site'">([\s\S]*?)<\/template>/.exec(sfc);
    expect(cell, "找不到站点那一列的分支").toBeTruthy();
    expect(cell![1]).toContain("<HoverTip");
    expect(cell![1]).toContain('siteNameOf(rowSiteId(record))');
    expect(cell![1]).toContain("<SiteFavicon");
  });

  it("那颗「发送并换为基准」已经删干净（用户 2026-10-20：设为基准后就会自动发送）", () => {
    expect(sfc).not.toContain("sendOneAndPromote");
    expect(sfc).not.toContain("sendAndSetBase");
  });

  it("换基准那一步必须写着 removeData: false —— 改成 true 就是把整批副本的数据删了", () => {
    // 按**函数体**判，而不是按整个文件判（v0.133.0）：「删除辅种任务」那颗新的勾选框会在另一条链上写
    // `removeData: true`，它删的是用户明确勾过的那一份。整文件级的 not.toMatch 会把两条链并成一档 ——
    // 那条断言当初的意思也只是「换基准这一条不许删文件」，而不是「全文件只许出现一个 removeData」。
    const body = /async function dropOldBase[\s\S]*?\n\}/.exec(sfc);
    expect(body, "找不到 dropOldBase 本体").toBeTruthy();
    expect(body![0]).toMatch(/removeData: false/);
    expect(body![0]).not.toMatch(/removeData:\s*true/);
  });

  it("换基准那一趟的先后：先起过渡标记 → 发送 → 发成功才存顺序 → 清标记 → 才删原基准；没发出去就退回顺序、存储根本没写", () => {
    const body = /async function setAsBaseTorrent[\s\S]*?\n\}/.exec(sfc);
    expect(body, "找不到 setAsBaseTorrent 本体").toBeTruthy();
    const at = (s: string) => body![0].indexOf(s);
    const sent = at("const sent = await sendTorrentsToDownloader");
    expect(sent).toBeGreaterThan(-1);
    // 过渡标记必须在发送之前写（v0.139.4）：发送期间存储里的 items[0] 还是旧基准，
    // 没有这个标记，后台/回查会把刚进下载器、正在校验的新基准当成「在下载的辅种条目」暂停
    expect(at("await markRebaseTo(task, item)")).toBeGreaterThan(-1);
    expect(at("await markRebaseTo(task, item)")).toBeLessThan(sent);
    expect(at("updateKeepUploadTask")).toBeGreaterThan(sent);
    expect(at("await dropOldBase")).toBeGreaterThan(at("updateKeepUploadTask"));
    // 成功那一支：落盘之后、删旧基准之前先把标记清掉
    const clearAt = body![0].lastIndexOf("await clearRebaseTo(task)");
    expect(clearAt).toBeGreaterThan(at("updateKeepUploadTask"));
    expect(at("await dropOldBase")).toBeGreaterThan(clearAt);
    // 「没发出去就不许删、也不许写存储」是这条链上唯一那道闸，被拆掉就会留下「既没新的也没旧的」，
    // 且存储里新条占着第一位让按钮没法重试（v0.139.3 之前的事故）。
    // ⚠️ 这里必须先验 it 存在再用位置比：`indexOf` 找不到时是 -1，而 -1 小于任何位置，
    // 只写「排在 dropOldBase 之前」的话，把整道 `if (!sent)` 删掉反而是绿的（反证第一次就全绿，抓到的正是这条）。
    const gate = /if \(!sent\) \{([\s\S]*?)\n {2}\}/.exec(body![0]);
    expect(gate, "找不到「没发出去就不许删」那道闸").toBeTruthy();
    expect(gate![0]).toContain("return;");
    expect(gate![0]).toContain("task.items.splice(0, 1)");
    expect(gate![0]).toContain("task.items.splice(itemIndex, 0, item)");
    // 失败退回时也要把过渡标记清掉（否则失败后十分钟内后台都以为正在换基准、什么都不做）
    expect(gate![0]).toContain("await clearRebaseTo(task)");
    expect(at("if (!sent)")).toBeLessThan(at("updateKeepUploadTask"));
    expect(at("if (!sent)")).toBeLessThan(at("await dropOldBase"));
  });

  it("删不删、删哪一条都只问那份判据，组件里不许自己再判一遍或再查一遍表", () => {
    const body = /async function dropOldBase[\s\S]*?\n\}/.exec(sfc);
    expect(body, "找不到 dropOldBase 本体").toBeTruthy();
    expect(body![0]).toContain("decideOldBaseRemoval({");
    expect(body![0]).not.toContain('=== "notFound"');
    expect(body![0]).not.toContain('=== "shared"');
    // 「查第二遍表取 id」正是让这两半各说一套的写法：判据判的是一条、删下去的是另一条
    expect(body![0]).not.toContain(".find(");
    expect(body![0]).toContain("id: result.id");
  });
});

/**
 * 界面那句「为什么没删」走的是**动态拼出来的** i18n 键
 * （`t(\`KeepUploadTask.rebase.keep.${outcome}\`)`），防线③ 只看字面 `t("a.b.c")`，看不见这种。
 * 所以这里把「判据能返回的每一档」与「两侧文案里有的每一档」对账：加一档判据而忘了补键，
 * 界面上不会报错，只会画出键路径本身（`KeepUploadTask.rebase.keep.xxx`）。
 */
describe("每一档结论都说得出一句人话", () => {
  /** 六档各造一条只落在那一档的输入 —— 集合对不上就说明有档位没被覆盖到 */
  const oneOfEach = {
    removed: decide({}),
    noHash: decide({ oldHash: "" }),
    sameAsNew: decide({ newHash: "aa" }),
    shared: decide({ sameInTask: 1 }),
    unreachable: decide({ downloaderEntries: null }),
    notFound: decide({ downloaderEntries: [] }),
  };
  const reasons = ["noHash", "sameAsNew", "shared", "unreachable", "notFound"];

  it("判据返回的档位集合与用例摆的六档一字不差", () => {
    expect([...new Set(Object.values(oneOfEach))].sort()).toEqual([...reasons, "removed"].sort());
  });

  for (const file of ["zh_CN", "en"]) {
    it(`${file}.json 里那五档原因都在，一档不多一档不少`, () => {
      const locale = JSON.parse(
        readFileSync(new URL(`../../src/locales/${file}.json`, import.meta.url), "utf8"),
      ) as { KeepUploadTask: { rebase: Record<string, unknown> } };
      const rebase = locale.KeepUploadTask.rebase;
      expect(Object.keys(rebase.keep as object).sort()).toEqual([...reasons].sort());
      for (const key of ["removed", "kept", "failed", "refused", "sendFailed"]) {
        expect(typeof rebase[key]).toBe("string");
      }
    });
  }
});

/**
 * 后台替「换基准待删旧基准」收尾那一层判据（v0.139.3）。
 * 同样的不对称：漏删只是多留一条任务记录；误删是把还在用的种子停了，所以该等的一律 wait。
 */
describe("换基准待删旧基准：后台什么时候动手", () => {
  type TInput = Parameters<typeof planPendingOldBaseRemoval<string>>[0];
  const pendingBase: TInput = {
    pendingHash: "aa",
    newHash: "bb",
    newBasePresent: true,
    newBaseHealthy: true,
    reachable: true,
    sameInTask: 0,
    sameInOtherTasks: 0,
    downloaderEntries: [
      { hash: "aa", id: "id-aa" },
      { hash: "bb", id: "id-bb" },
    ],
  };
  const plan = (over: Partial<TInput> = {}) => planPendingOldBaseRemoval<string>({ ...pendingBase, ...over });

  it("新基准确认在下载器里且状态正常、旧基准也在 → 删，并交回下载器的 id", () => {
    expect(plan()).toEqual({ kind: "remove", id: "id-aa" });
  });

  it("下载器连不上 → 等下一轮（不许把列表没拿到读成旧基准不在了）", () => {
    expect(plan({ reachable: false })).toEqual({ kind: "wait", reason: "unreachable" });
    expect(plan({ downloaderEntries: null })).toEqual({ kind: "wait", reason: "unreachable" });
  });

  it("新基准还没进下载器 / 状态异常（可能只是还没刷进列表缓存）→ 等，不先删旧的", () => {
    expect(plan({ newBasePresent: false })).toEqual({ kind: "wait", reason: "newBaseNotReady" });
    expect(plan({ newBaseHealthy: false })).toEqual({ kind: "wait", reason: "newBaseNotReady" });
  });

  it("旧基准已经不在下载器里 / 被共用 / 新旧同一条 → 不用再删了，清待办并说得出原因", () => {
    expect(plan({ downloaderEntries: [{ hash: "bb", id: "id-bb" }] })).toEqual({ kind: "clear", reason: "notFound" });
    expect(plan({ sameInTask: 1 })).toEqual({ kind: "clear", reason: "shared" });
    expect(plan({ sameInOtherTasks: 2 })).toEqual({ kind: "clear", reason: "shared" });
    expect(plan({ newHash: "aa" })).toEqual({ kind: "clear", reason: "sameAsNew" });
    expect(plan({ pendingHash: "" })).toEqual({ kind: "clear", reason: "noHash" });
  });

  it("「新基准没就绪」排在「旧基准该不该删」之前 —— 新的是坏的就不许先把旧的清掉", () => {
    expect(plan({ newBasePresent: false, sameInTask: 1 })).toEqual({ kind: "wait", reason: "newBaseNotReady" });
  });
});

/**
 * 「正在换基准」的过渡标记（`task.rebaseTo`，v0.139.4）。
 * 有它的时候页面与后台都认它指向的那一条是基准（正在校验/下载不暂停、后台不动手）。
 * 过期规则要钉住：页面中途被关掉也不能把任务永久锁住。
 */
describe("换基准过渡标记：什么时候还算「正在换」", () => {
  const now = 1_000_000;
  const task = (over: { hash?: string; at?: number } = {}) => ({
    rebaseTo: { hash: "BB", at: now - 5_000, ...over },
  });

  it("刚写下的标记算在过渡期，且目标 hash 归一成小写", () => {
    expect(isRebaseInFlight(task(), now)).toBe(true);
    expect(rebaseTargetHash(task(), now)).toBe("bb");
  });

  it("没写标记 / hash 为空 / 时刻非法 → 不算过渡期", () => {
    expect(isRebaseInFlight(undefined, now)).toBe(false);
    expect(isRebaseInFlight({}, now)).toBe(false);
    expect(isRebaseInFlight(task({ hash: "  " }), now)).toBe(false);
    expect(isRebaseInFlight(task({ at: 0 }), now)).toBe(false);
    expect(rebaseTargetHash({}, now)).toBe("");
  });

  it("超过有效期 → 自动作废（页面中途关掉不会把任务一直锁住）", () => {
    expect(isRebaseInFlight(task({ at: now - REBASE_TO_TTL_MS - 1 }), now)).toBe(false);
    expect(rebaseTargetHash(task({ at: now - REBASE_TO_TTL_MS - 1 }), now)).toBe("");
  });
});
