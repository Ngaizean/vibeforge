import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPolishFetch } from "../transport.mjs";
import { protect } from "../polish.mjs";

const ORIGINAL = "本批次共交付 1,234 台设备，工期 3 天，合格率 98.50%，详见 https://example.com/report。";
const answer = output => ({ id: "resp_original", object: "response", status: "completed",
  model: "answer-polish", output, usage: { input_tokens: 42, output_tokens: 13, total_tokens: 55 } });
const message = text => ({ type: "message", role: "assistant", id: "msg_final",
  phase: "final_answer", status: "completed", content: [{ type: "output_text", text, annotations: [] }] });

// edit(draft, index) -> string | { finish, draft }; index counts editor calls.
function setup(edit, settings = {}) {
  const logs = [], editorCalls = [];
  let index = 0;
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (new Headers(init.headers).get("x-polish-stage") === "gpt") {
      return Response.json(answer([message(ORIGINAL)]));
    }
    editorCalls.push(body);
    const { 待润色答复 } = JSON.parse(body.messages[1].content);
    const outcome = typeof edit === "function" ? edit(待润色答复, index++) : edit;
    if (outcome instanceof Error) throw outcome;
    if (outcome instanceof Response) return outcome;
    const draft = typeof outcome === "string" ? outcome : outcome?.draft ?? "";
    const finish = typeof outcome === "string" ? "stop" : outcome?.finish ?? "stop";
    return Response.json({ choices: [{ finish_reason: finish, message: { content: draft } }] });
  };
  return { fetch: createPolishFetch(settings, { fetch, log: (...x) => logs.push(x) }), logs, editorCalls };
}

const run = ctx => ctx.fetch("http://127.0.0.1:3425/v1/responses", {
  method: "POST",
  headers: { "content-type": "application/json", "x-polish-session": "session-fixture" },
  body: JSON.stringify({ model: "answer-polish", stream: false, input: "请汇总本批次数据" }),
});
const firstSaved = async dir => JSON.parse(await readFile(join(dir, (await readdir(dir))[0]), "utf8"));

const withDir = async body => {
  const dir = await mkdtemp(join(tmpdir(), "polish-debug-"));
  try { return await body(dir); } finally { await rm(dir, { recursive: true, force: true }); }
};

test("a changed value is rejected with both diff lists and captured", async () => {
  await withDir(async dir => {
    const ctx = setup(draft => draft.replace("1,234", "1,235"),
      { debugRejections: true, debugDir: dir, polishRetries: 0 });
    const res = await run(ctx);
    const data = await res.json();
    assert.equal(data.output[0].content[0].text, ORIGINAL);
    assert.deepEqual(ctx.logs.at(-1), ["fallback", "numbers-changed"]);
    const files = await readdir(dir);
    assert.equal(files.length, 1);
    const saved = await firstSaved(dir);
    assert.equal(saved.reason, "numbers-changed");
    assert.equal(saved.attempt, 0);
    assert.equal(saved.editor, "group/polish-bridge-editor");
    assert.equal(saved.editorTarget, "group/polish-bridge-editor");
    assert.equal(saved.question, "请汇总本批次数据");
    assert.equal(saved.original, ORIGINAL);
    assert.notEqual(saved.draft, ORIGINAL);
    assert.deepEqual(saved.details, { added: ["1,235"], removed: ["1,234"] });
    assert.equal(typeof saved.lengthRatio, "number");
  });
});

test("formatting drift passes and polishes without a rejection", async () => {
  await withDir(async dir => {
    const ctx = setup(draft => draft.replace("1,234", "1234").replace("98.50%", "98.5%"),
      { debugRejections: true, debugDir: dir, polishRetries: 0 });
    const res = await run(ctx);
    const data = await res.json();
    assert.equal(data.output[0].content[0].text.includes("交付 1234 台"), true);
    assert.equal(data.output[0].content[0].text.includes("合格率 98.5%"), true);
    assert.deepEqual(ctx.logs.at(-1), ["polished"]);
    assert.deepEqual(await readdir(dir), []);
  });
});

test("an invented numeral is rejected by default and welcomed when allowed", async () => {
  await withDir(async dir => {
    const invented = draft => draft.replace("工期 3 天", "工期 3 天（72 小时）");
    const ctx = setup(invented, { debugRejections: true, debugDir: dir, polishRetries: 0 });
    await run(ctx);
    const saved = await firstSaved(dir);
    assert.equal(saved.reason, "numbers-changed");
    assert.deepEqual(saved.details, { added: ["72"], removed: [] });

    const allowed = setup(invented, { allowAddedNumerals: true, polishRetries: 0 });
    const res = await run(allowed);
    const data = await res.json();
    assert.equal(data.output[0].content[0].text.includes("（72 小时）"), true);
    assert.deepEqual(allowed.logs.at(-1), ["polished"]);
  });
});

test("a retry hands the violation lists back and a fixed second pass wins", async () => {
  await withDir(async dir => {
    const ctx = setup((draft, index) => index === 0 ? draft.replace("1,234", "1,235") : draft,
      { debugRejections: true, debugDir: dir });
    const res = await run(ctx);
    const data = await res.json();
    assert.deepEqual(ctx.logs.at(-1), ["polished"]);
    assert.equal(data.output[0].content[0].text, ORIGINAL);
    assert.equal(ctx.editorCalls.length, 2);
    const payload = JSON.parse(ctx.editorCalls[1].messages[1].content);
    assert.match(payload.上一稿的问题, /1,235/);
    assert.match(payload.上一稿的问题, /1,234/);
    const files = await readdir(dir);
    assert.equal(files.length, 1);
    const saved = await firstSaved(dir);
    assert.equal(saved.attempt, 0);
    assert.equal(saved.reason, "numbers-changed");
  });
});

test("retries exhausted still falls back to the original answer", async () => {
  await withDir(async dir => {
    const ctx = setup(draft => draft.replace("1,234", "1,235"),
      { debugRejections: true, debugDir: dir, polishRetries: 1 });
    const res = await run(ctx);
    const data = await res.json();
    assert.equal(data.output[0].content[0].text, ORIGINAL);
    assert.equal(ctx.editorCalls.length, 2);
    assert.equal((await readdir(dir)).length, 2);
    assert.deepEqual(ctx.logs.at(-1), ["fallback", "numbers-changed"]);
  });
});

test("the fallback editor takes over after the primary keeps failing", async () => {
  await withDir(async dir => {
    const ctx = setup((draft, index) => index === 0 ? draft.replace("1,234", "1,235") : draft,
      { debugRejections: true, debugDir: dir, polishRetries: 0,
        fallbackEditorTarget: "deepseek/deepseek-flash" });
    const res = await run(ctx);
    const data = await res.json();
    assert.deepEqual(ctx.logs.at(-1), ["polished"]);
    assert.equal(data.output[0].content[0].text, ORIGINAL);
    assert.deepEqual(ctx.editorCalls.map(b => b.model),
      ["group/polish-bridge-editor", "deepseek/deepseek-flash"]);
    // Only the failed primary pass is a rejection; the fallback succeeded,
    // so its draft was restored and never captured.
    const files = await readdir(dir);
    assert.equal(files.length, 1);
    const saved = await firstSaved(dir);
    assert.equal(saved.attempt, 0);
    assert.equal(saved.editor, "group/polish-bridge-editor");
  });
});

test("an invalid fallback target is named as such", () => {
  assert.throws(() => createPolishFetch({ fallbackEditorTarget: "no-slash-target" }),
    /fallback-editor-target-invalid/);
});

test("debug capture stays off unless the option is set", async () => {
  await withDir(async dir => {
    const ctx = setup(draft => draft.replace("1,234", "1,235"), { polishRetries: 0 });
    await run(ctx);
    assert.deepEqual(await readdir(dir), []);
    assert.deepEqual(ctx.logs.at(-1), ["fallback", "numbers-changed"]);
  });
});

test("a truncated editor draft is captured as editor-incomplete", async () => {
  await withDir(async dir => {
    const ctx = setup(() => ({ finish: "length", draft: "未写完的半句" }),
      { debugRejections: true, debugDir: dir, polishRetries: 0 });
    await run(ctx);
    const files = await readdir(dir);
    assert.equal(files.length, 1);
    const saved = JSON.parse(await readFile(join(dir, files[0]), "utf8"));
    assert.equal(saved.reason, "editor-incomplete");
    assert.equal(saved.draft, "未写完的半句");
  });
});

test("a rewritten placeholder is reported with the token and its count", async () => {
  await withDir(async dir => {
    const ctx = setup(draft => draft.replace(/⟦KEEP_[^\n]*?⟧/g, "（报告链接）"),
      { guardMode: "full", debugRejections: true, debugDir: dir, polishRetries: 0 });
    await run(ctx);
    const saved = await firstSaved(dir);
    assert.equal(saved.reason, "protected-content-changed");
    assert.match(saved.details.token, /^⟦KEEP_[0-9a-f]{12}_0⟧$/);
    assert.equal(saved.details.count, 0);
  });
});

test("restore reports a stray placeholder with its sample text", () => {
  const held = protect("参考 https://example.com/a。");
  assert.throws(() => held.restore(`另见 ⟦KEEP_deadbeef_9⟧。${held.text}`),
    error => error.message === "unknown-placeholder" && error.details.sample === "⟦KEEP_deadbeef_9⟧");
});

test("compressing a value's repeated mentions passes while losing it fails", () => {
  // 任务 128 appears three times in the original; a compression that keeps one
  // mention deduplicates, it does not tamper.
  const held = protect("任务 128 等待 13.6 毫秒，随后任务 128 完成，全程只有任务 128 一条记录。");
  const once = held.text.replace("，随后任务 128 完成，全程只有任务 128 一条记录。", "，随后完成。");
  const { text } = held.restore(once);
  assert.match(text, /任务 128 等待 13\.6 毫秒，随后完成。/);
  // Drop the value entirely and the diff names it as missing.
  assert.throws(() => protect("总耗时 13.6 毫秒。").restore("总耗时约十四毫秒。"),
    error => error.message === "numbers-changed" && error.details.removed.join() === "13.6");
});

test("an editor HTTP error retries before falling back", async () => {
  const ctx = setup((draft, index) => index === 0
    ? new Response("busy", { status: 503 }) : draft.replace("1,234", "1234"),
    { polishRetries: 1 });
  const result = await (await run(ctx)).json();
  assert.equal(ctx.editorCalls.length, 2);
  assert.equal(result.output[0].content[0].text.includes("交付 1234 台"), true);
  assert.deepEqual(ctx.logs.at(-1), ["polished"]);
});

test("an editor timeout skips the primary retry and moves to the fallback target", async () => {
  const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
  const ctx = setup((draft, index) => index === 0 ? timeout : draft.replace("1,234", "1234"),
    { polishRetries: 1, fallbackEditorTarget: "deepseek/deepseek-flash" });
  const result = await (await run(ctx)).json();
  assert.deepEqual(ctx.editorCalls.map(call => call.model),
    ["group/polish-bridge-editor", "deepseek/deepseek-flash"]);
  assert.equal(result.output[0].content[0].text.includes("交付 1234 台"), true);
  assert.deepEqual(ctx.logs.at(-1), ["polished"]);
});

test("malformed editor JSON is treated as a retryable editor failure", async () => {
  const ctx = setup((draft, index) => index === 0
    ? new Response("not-json", { status: 200 }) : draft.replace("1,234", "1234"),
    { polishRetries: 1 });
  const result = await (await run(ctx)).json();
  assert.equal(ctx.editorCalls.length, 2);
  assert.equal(result.output[0].content[0].text.includes("交付 1234 台"), true);
  assert.deepEqual(ctx.logs.at(-1), ["polished"]);
});
