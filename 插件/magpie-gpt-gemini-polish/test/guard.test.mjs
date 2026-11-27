import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPolishFetch } from "../transport.mjs";

const ANSWER = [
  "两种记录格式的缓冲区大小不同。",
  "",
  "```text",
  "任务 6 完成 → 任务 128 等待 13.6 毫秒 → 任务 128 继续",
  "```",
  "",
  "原有模式每个槽位是 16 字节，动态模式每个槽位是 48 字节，包含六个 64 位数，实验脚本按 12 个整数分配。",
].join("\n");
const answer = output => ({ id: "resp_original", object: "response", status: "completed",
  model: "answer-polish", output, usage: { input_tokens: 42, output_tokens: 13, total_tokens: 55 } });
const message = text => ({ type: "message", role: "assistant", id: "msg_final",
  phase: "final_answer", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });

// edit(draft, index) -> string | { finish, draft }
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
  body: JSON.stringify({ model: "answer-polish", stream: false, input: "两种格式差多少" }),
});

test("numbers mode shows the editor the raw answer, diagrams included", async () => {
  const ctx = setup(draft => draft.replace("包含六个 64 位数", "包含六个 64 位字段"));
  await run(ctx);
  const payload = JSON.parse(ctx.editorCalls[0].messages[1].content);
  assert.match(payload.待润色答复, /```text/);
  assert.equal(payload.待润色答复.includes("⟦KEEP_"), false);
  assert.match(ctx.editorCalls[0].messages[0].content, /这是重写，不是修补/);
  assert.match(ctx.editorCalls[0].messages[0].content, /把图表和箭头图融进段落叙述/);
});

test("numbers mode lets a rewrite turn the diagram into prose and keeps facts", async () => {
  const ctx = setup(draft => [
    "缓冲区大小由记录格式决定：原有模式每个槽位 16 字节，动态模式每个槽位 48 字节，",
    "对应六个 64 位数，因此实验脚本按 12 个整数分配。一次真实流转是：任务 6 完成后，",
    "任务 128 等待 13.6 毫秒再继续。",
  ].join(""));
  const res = await run(ctx);
  const data = await res.json();
  assert.deepEqual(ctx.logs.at(-1), ["polished"]);
  const text = data.output[0].content[0].text;
  for (const value of ["16 字节", "48 字节", "64 位", "12 个整数", "13.6 毫秒", "任务 128"]) {
    assert.match(text, new RegExp(value));
  }
  assert.equal(text.includes("```"), false);
});

test("numbers mode rejects a lost value and the retry feedback names it", async () => {
  const ctx = setup((draft, index) => index === 0
    ? draft.replace("包含六个 64 位数，实验脚本按 12 个整数分配。", "")
    : draft);
  const res = await run(ctx);
  const data = await res.json();
  assert.deepEqual(ctx.logs.at(-1), ["polished"]);
  assert.equal(ctx.editorCalls.length, 2);
  const payload = JSON.parse(ctx.editorCalls[1].messages[1].content);
  assert.match(payload.上一稿的问题, /64/);
  assert.match(payload.上一稿的问题, /12/);
  assert.equal(data.output[0].content[0].text.includes("六个 64 位数"), true);
});

test("off mode delivers the draft verbatim, changed numbers and all", async () => {
  const wild = [
    "记录槽位从 16 字节扩展到了 96 字节（约 20 个字段），所以脚本按 24 个整数分配。",
    "一句话总结：任务 128 大约等了 20 毫秒。",
  ].join("");
  const ctx = setup(() => wild, { guardMode: "off" });
  const res = await run(ctx);
  const data = await res.json();
  assert.equal(data.output[0].content[0].text, wild);
  assert.deepEqual(ctx.logs.at(-1), ["polished"]);
});

test("off mode still falls back when the editor returns nothing", async () => {
  const ctx = setup(() => ({ finish: "stop", draft: "   " }), { guardMode: "off", polishRetries: 0 });
  const res = await run(ctx);
  const data = await res.json();
  assert.equal(data.output[0].content[0].text, ANSWER);
  assert.deepEqual(ctx.logs.at(-1), ["fallback", "empty-polish"]);
  assert.equal(ctx.editorCalls.length, 1);
});

test("an unknown guardMode resolves to numbers", async () => {
  const ctx = setup(draft => draft, { guardMode: "sometimes" });
  await run(ctx);
  const payload = JSON.parse(ctx.editorCalls[0].messages[1].content);
  assert.equal(payload.待润色答复.includes("```text"), true);
});
