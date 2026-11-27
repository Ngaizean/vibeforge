import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPolishFetch } from "../transport.mjs";
import { protect } from "../polish.mjs";

// 一份典型的 GPT 技术答复：大量围栏代码块（示意图与 Python 代码）、行内代码、
// 编号列表，散文数字只有 16 / 48 / 64。它是校验规则的现实样本。
const ANSWER = [
  "补充两个实现层面的细节，可以帮助你更准确地理解当前代码状态。",
  "",
  "## `OmniScopeManager` 是标准入口",
  "",
  "标准使用方式从 `OmniScopeManager` 开始，主要实现位于：",
  "",
  "```text",
  "omniscope/python/manager.py",
  "```",
  "",
  "它大致负责四件事：",
  "",
  "1. 读取 `config.ini`。",
  "2. 在显卡上分配分析缓冲区。",
  "3. 激活 `ptxas` 拦截并编译内核。",
  "4. 内核运行结束后调用 `finalize()` 导出结果。",
  "",
  "标准调用关系是：",
  "",
  "```text",
  "OmniScopeManager()",
  "  ↓",
  "manager.compile()",
  "  ↓",
  "runtime/hooks.py",
  "  ↓",
  "nvcc",
  "  ↓",
  "ptxas 拦截器",
  "  ↓",
  "instrument.py",
  "  ↓",
  "真实 ptxas",
  "```",
  "",
  "内核启动时，`hooks.py` 会生成一个包装函数，把用户原来的内核参数和分析缓冲区一起传给插桩后的内核。",
  "",
  "`manager.finalize()` 再把显卡上的缓冲区复制回主机，并调用：",
  "",
  "```text",
  "output/pipeline.py",
  "```",
  "",
  "完成解码、原始数据保存、报告生成和轨迹生成。",
  "",
  "## 原有记录大小和动态记录大小不同",
  "",
  "原有时钟模式每个槽位通常是 16 字节。`manager.py` 按这个大小分配缓冲区，代码逻辑相当于：",
  "",
  "```python",
  "n_thread * l_buffer * 4 * sizeof(int32)",
  "```",
  "",
  "也就是：",
  "",
  "```text",
  "n_thread × l_buffer × 16 字节",
  "```",
  "",
  "我们新增的动态模式每个槽位是 48 字节，包含六个 64 位数：",
  "",
  "```text",
  "t0, t1, t2, key, dep, padding",
  "```",
  "",
  "因此动态模式需要：",
  "",
  "```text",
  "n_thread × l_buffer × 48 字节",
  "```",
  "",
  "当前实验脚本已经按照 48 字节分配缓冲区，例如：",
  "",
  "```python",
  "prof = cp.zeros(N_THREAD * L_BUFFER * 12, cp.uint32)",
  "```",
  "",
  "但当前本地动态分支里的 `OmniScopeManager` 仍然按照原有的 16 字节格式分配缓冲区。这意味着：",
  "",
  "- 直接使用实验脚本运行动态内核可以工作；",
  "- 直接走标准 `OmniScopeManager` 的动态路径还不完整；",
  "- 需要先让管理器根据记录模式分配正确大小的缓冲区。",
  "",
  "## 标准导出流程的准确断点",
  "",
  "标准导出管线的顺序是：",
  "",
  "```text",
  "decode_buffer()",
  "  ↓",
  "保存原始数据",
  "  ↓",
  "print_cycle_summary()",
  "  ↓",
  "sanitize_pipeline()",
  "  ↓",
  "generate_report()",
  "  ↓",
  "export_trace()",
  "```",
  "",
  "动态模式目前和这条流程有三处不兼容。",
  "",
  "第一，动态数据不是原有的四列时钟记录。它包含三个时间、一个任务地址和一个依赖地址。",
  "",
  "第二，动态元数据目前只有动态锚点信息，没有普通报告所需要的源代码位置字段。`sanitize_pipeline()` 仍然假设每个探针都有 `loc`。",
  "",
  "第三，报告和轨迹代码仍然把记录解释成普通探针的开始编号、结束编号和时钟值。它们还没有动态任务记录对应的处理方式。",
  "",
  "所以当前动态实验真正使用的是：",
  "",
  "```text",
  "真实 OmniScope 编译和插桩",
  "  ↓",
  "独立运行脚本",
  "  ↓",
  "直接读取原始 48 字节记录",
  "  ↓",
  "独立完成任务和因果分析",
  "```",
  "",
  "还没有形成：",
  "",
  "```text",
  "OmniScopeManager",
  "  ↓",
  "动态缓冲区分配",
  "  ↓",
  "动态解码",
  "  ↓",
  "动态报告和轨迹",
  "```",
  "",
  "这也说明了后续代码工作的自然顺序：",
  "",
  "1. 让 `manager.py` 根据模式分配 16 字节或 48 字节槽位。",
  "2. 让 `decode.py` 输出稳定的动态记录对象。",
  "3. 让 `pipeline.py` 根据记录模式选择不同的分析分支。",
  "4. 为动态报告定义任务、等待、忙碌时间和依赖关系字段。",
  "5. 让 `report.py` 和 `trace.py` 不再把动态记录误认为普通探针记录。",
  "",
  "前面实验已经证明动态插桩本身能够生成正确数据。当前缺少的是把这套数据模型接入 OmniScope 原有的管理器和输出系统。",
].join("\n");

const answer = output => ({ id: "resp_original", object: "response", status: "completed",
  model: "answer-polish", output, usage: { input_tokens: 42, output_tokens: 13, total_tokens: 55 } });
const message = text => ({ type: "message", role: "assistant", id: "msg_final",
  phase: "final_answer", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });

function setup(edit, settings = {}) {
  const logs = [], editorCalls = [];
  let index = 0;
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (new Headers(init.headers).get("x-polish-stage") === "gpt") {
      return Response.json(answer([message(ANSWER)]));
    }
    editorCalls.push(body);
    const { 待润色答复 } = JSON.parse(body.messages[1].content);
    const outcome = typeof edit === "function" ? edit(待润色答复, index++) : edit;
    const draft = typeof outcome === "string" ? outcome : outcome?.draft ?? "";
    const finish = typeof outcome === "string" ? "stop" : outcome?.finish ?? "stop";
    return Response.json({ choices: [{ finish_reason: finish, message: { content: draft } }] });
  };
  return { fetch: createPolishFetch(settings, { fetch, log: (...x) => logs.push(x) }), logs, editorCalls };
}

const run = ctx => ctx.fetch("http://127.0.0.1:3425/v1/responses", {
  method: "POST",
  headers: { "content-type": "application/json", "x-polish-session": "session-fixture" },
  body: JSON.stringify({ model: "answer-polish", stream: false, input: "补充实现细节" }),
});
const firstSaved = async dir => JSON.parse(await readFile(join(dir, (await readdir(dir))[0]), "utf8"));
const withDir = async body => {
  const dir = await mkdtemp(join(tmpdir(), "polish-fixture-"));
  try { return await body(dir); } finally { await rm(dir, { recursive: true, force: true }); }
};
const fenced = text => (text.match(/```[a-z]*\n[\s\S]*?\n```/g) ?? []);

test("the fixture round-trips through mask and restore byte-identically", () => {
  const held = protect(ANSWER, []);
  const { text, annotations } = held.restore(held.text);
  assert.equal(text, ANSWER);
  assert.deepEqual(annotations, []);
});

test("masking hides code and inline spans but leaves prose and structure editable", () => {
  const held = protect(ANSWER, []);
  // prose the editor must see and rewrite
  assert.match(held.text, /## 原有记录大小和动态记录大小不同/);
  assert.match(held.text, /每个槽位通常是 16 字节/);
  assert.match(held.text, /包含六个 64 位数/);
  assert.match(held.text, /动态模式目前和这条流程有三处不兼容。/);
  // every fenced block and inline span is behind placeholders
  assert.equal(/```/.test(held.text), false);
  assert.equal(held.text.includes("`config.ini`"), false);
  assert.equal(held.text.includes("`ptxas`"), false);
  assert.match(held.text, /⟦KEEP_[0-9a-f]{12}_\d+⟧/);
});

test("a faithful compression that deletes redundant prose passes", () => {
  const held = protect(ANSWER, []);
  // 只删没有占位符、没有独有数值的句子：开头的引入、无数字的列表项、结尾的总结。
  const compressed = held.text
    .replace("补充两个实现层面的细节，可以帮助你更准确地理解当前代码状态。\n\n", "")
    .replace("- 直接使用实验脚本运行动态内核可以工作；\n", "")
    .replace("完成解码、原始数据保存、报告生成和轨迹生成。\n\n", "")
    .replace("前面实验已经证明动态插桩本身能够生成正确数据。当前缺少的是把这套数据模型接入 OmniScope 原有的管理器和输出系统。", "");
  const { text } = held.restore(compressed);
  assert.equal(text.length < ANSWER.length, true);
  // 数值与代码块逐字保留
  for (const value of ["16 字节", "48 字节", "64 位数"]) assert.match(text, new RegExp(value));
  assert.deepEqual(fenced(text), fenced(ANSWER));
});

test("compressing away the only mention of a fact is rejected", async () => {
  await withDir(async dir => {
    // 删掉"六个 64 位数"这句话：64 在全文仅此一处，属于事实丢失
    const ctx = setup(draft => draft.replace("我们新增的动态模式每个槽位是 48 字节，包含六个 64 位数：\n\n", ""),
      { debugRejections: true, debugDir: dir, polishRetries: 0 });
    await run(ctx);
    assert.deepEqual(ctx.logs.at(-1), ["fallback", "numbers-changed"]);
    const saved = await firstSaved(dir);
    assert.deepEqual(saved.details, { added: [], removed: ["64"] });
    assert.equal(typeof saved.lengthRatio, "number");
    assert.equal(saved.lengthRatio < 1, true);
  });
});

test("swapping 48 for 64 in prose is rejected as an invention, or allowed on the switch", async () => {
  const held = protect(ANSWER, []);
  const swapped = held.text.replace("每个槽位是 48 字节", "每个槽位是 64 字节");
  assert.throws(() => held.restore(swapped),
    error => error.message === "numbers-changed" && error.details.added.join() === "64");
  // 64 早已存在于原文其他位置，但超次数的出现仍是编造——严格方向按次数计。
  const lenient = protect(ANSWER, [], { allowAddedNumerals: true });
  const swappedLenient = lenient.text.replace("每个槽位是 48 字节", "每个槽位是 64 字节");
  const { text } = lenient.restore(swappedLenient);
  assert.match(text, /每个槽位是 64 字节/);
});

test("renumbering the plan list is not a numeral change", () => {
  const held = protect(ANSWER, []);
  const swapped = held.text
    .replace("1. 让 ⟦", "9. 让 ⟦")
    .replace("2. 让 ⟦", "8. 让 ⟦");
  const { text } = held.restore(swapped);
  assert.match(text, /9\. 让 `manager\.py` 根据模式分配 16 字节或 48 字节槽位。/);
});

test("dropping or duplicating a placeholder is rejected with the token", () => {
  const held = protect(ANSWER, []);
  const token = held.text.match(/⟦KEEP_[0-9a-f]{12}_0⟧/)[0];
  assert.throws(() => held.restore(held.text.replace(token, "（manager.py 路径）")),
    error => error.message === "protected-content-changed" && error.details.count === 0);
  assert.throws(() => held.restore(held.text + "\n" + token),
    error => error.message === "protected-content-changed" && error.details.count === 2);
});

test("a retry on the fixture names the lost value and the fixed pass wins", async () => {
  const ctx = setup((draft, index) => index === 0 ? draft.replace("包含六个 64 位数", "包含六个数字") : draft);
  const res = await run(ctx);
  const data = await res.json();
  assert.deepEqual(ctx.logs.at(-1), ["polished"]);
  assert.equal(data.output[0].content[0].text.includes("六个 64 位数"), true);
  assert.equal(ctx.editorCalls.length, 2);
  const payload = JSON.parse(ctx.editorCalls[1].messages[1].content);
  assert.match(payload.上一稿的问题, /64/);
});

test("debug capture on the fixture keeps code and prose separate", async () => {
  await withDir(async dir => {
    const ctx = setup(draft => draft.replace("包含六个 64 位数", "包含六个数字"),
      { guardMode: "full", debugRejections: true, debugDir: dir, polishRetries: 0 });
    await run(ctx);
    const saved = await firstSaved(dir);
    assert.equal(saved.original.includes("```python"), true);
    assert.equal(saved.masked.includes("```"), false);
    assert.equal(saved.draft.includes("⟦KEEP_"), true);
    assert.equal(saved.reason, "numbers-changed");
  });
});

test("an unclosed fence protects through the end of the fixture", () => {
  const unclosed = ANSWER.slice(0, ANSWER.lastIndexOf("```"));
  const held = protect(unclosed, []);
  assert.equal(/```/.test(held.text), false);
  const { text } = held.restore(held.text);
  assert.equal(text, unclosed);
});

test("section numbers in headers are structure, not facts", () => {
  const held = protect("## 1. 普通算子也可能遇到记录爆炸\n例如当 `N = 4096` 时耗时 5 毫秒。\n## 2. 为什么还能聚合\n共 3 条记录。", []);
  const merged = held.text
    .replace("## 1. ", "## ")
    .replace("## 2. ", "## ")
    .replace("例如当 ", "当 ");
  const { text } = held.restore(merged);
  assert.match(text, /## 普通算子也可能遇到记录爆炸/);
  assert.match(text, /耗时 5 毫秒/);
  assert.match(text, /共 3 条记录/);
});

test("signed and high-precision numerals cannot be silently changed", () => {
  const held = protect("变化量 -0.001，余额 9007199254740993。\n- 1. 项目。", []);
  assert.throws(() => held.restore(held.text.replace("-0.001", "0.001")),
    error => error.message === "numbers-changed");
  assert.throws(() => held.restore(held.text.replace("9007199254740993", "9007199254740992")),
    error => error.message === "numbers-changed");
  const decimal = protect("比例 1,234.567。", []);
  assert.throws(() => decimal.restore(decimal.text.replace("1,234.567", "1,234,567")),
    error => error.message === "numbers-changed");
  const year = protect("2024. 发布说明。", []);
  assert.throws(() => year.restore(year.text.replace("2024. 发布说明", "发布说明")),
    error => error.message === "numbers-changed");
  const renumbered = held.text.replace("- 1. 项目", "- 2. 项目");
  assert.doesNotThrow(() => held.restore(renumbered));
});

test("a literal KEEP placeholder in the source survives full protection", () => {
  const original = "用户原文中写着 ⟦KEEP_example⟧，后面还有 7 条。";
  const held = protect(original, []);
  assert.doesNotThrow(() => held.restore(held.text.replace("后面还有 7 条", "后面还有 7 条记录")));
  assert.equal(held.restore(held.text).text, original);
});
