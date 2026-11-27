import test from "node:test";
import assert from "node:assert/strict";
import plugin from "../index.mjs";
import { createPolishFetch, readSSE, PROVIDER } from "../transport.mjs";
import { protect } from "../polish.mjs";
import { DEFAULT_POLISH_PROMPT, DEFAULT_POLISH_PROMPT_NUMBERS } from "../prompt.mjs";

const textPart = text => ({ type: "output_text", text, annotations: [] });
const message = (text, phase = "final_answer", id = "msg_final") => ({
  type: "message", role: "assistant", id, phase, status: "completed", content: [textPart(text)],
});
const response = output => ({ id: "resp_original", object: "response", status: "completed",
  model: "answer-polish", output, usage: { input_tokens: 42, output_tokens: 13, total_tokens: 55 } });
const event = (type, fields) => ({ type, ...fields });
const finish = r => event("response.completed", { response: r });
function framesFor(r) {
  const frames = [event("response.created", { response: { ...r, status: "in_progress", output: [] } })];
  for (const [output_index, item] of r.output.entries()) {
    frames.push(event("response.output_item.added", { output_index, item: { ...item, content: [] } }));
    if (item.type === "message") {
      const part = item.content[0];
      const fields = { output_index, content_index: 0, item_id: item.id };
      frames.push(event("response.content_part.added", { ...fields, part: { ...part, text: "" } }));
      for (const delta of [...part.text]) frames.push(event("response.output_text.delta", { ...fields, delta }));
      frames.push(event("response.output_text.done", { ...fields, text: part.text }));
      frames.push(event("response.content_part.done", { ...fields, part }));
    }
    frames.push(event("response.output_item.done", { output_index, item }));
  }
  frames.push(finish(r));
  return frames.map((f, sequence_number) => ({ ...f, sequence_number }));
}
function sse(frames, fragmented = false) {
  const raw = frames.map(f => `event: ${f.type}\r\ndata: ${JSON.stringify(f)}\r\n\r\n`).join("") + "data: [DONE]\r\n\r\n";
  const bytes = new TextEncoder().encode(raw);
  return new Response(new ReadableStream({
    start(c) {
      if (fragmented) for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
      else c.enqueue(bytes);
      c.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}
function setup(upstream, edit = s => s.replace("复杂表述", "清楚解释"), settings = {}) {
  const calls = [], logs = [];
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, body, headers: new Headers(init.headers) });
    if (calls.at(-1).headers.get("x-polish-stage") === "gpt") return upstream;
    const draft = JSON.parse(body.messages[1].content).待润色答复;
    if (edit instanceof Error) throw edit;
    if (edit instanceof Response) return edit;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: edit(draft) } }] });
  };
  return { fetch: createPolishFetch(settings, { fetch, log: (...x) => logs.push(x) }), calls, logs };
}
async function run(ctx, fields = {}) {
  return ctx.fetch("http://127.0.0.1:3425/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", "x-polish-session": "session-fixture" },
    body: JSON.stringify({ model: "answer-polish", stream: true, input: "请解释原因", ...fields }),
  });
}
async function collect(res) {
  const frames = [];
  for await (const f of readSSE(res.body)) if (f.json) frames.push(f.json);
  return frames;
}

test("plugin advertises one generic Responses model and connects without another account", async () => {
  const hooks = await plugin();
  const config = {};
  await hooks.config(config);
  assert.equal(config.provider[PROVIDER].npm, "@ai-sdk/openai");
  assert.deepEqual(Object.keys(config.provider[PROVIDER].models), ["answer-polish"]);
  assert.deepEqual(config.provider[PROVIDER].models["answer-polish"].variants, {
    low: { reasoningEffort: "low" },
    medium: { reasoningEffort: "medium" },
    high: { reasoningEffort: "high" },
    xhigh: { reasoningEffort: "xhigh" },
    max: { reasoningEffort: "max" },
    ultra: { reasoningEffort: "ultra" },
  });
  assert.equal((await (await hooks.auth.methods[0].authorize()).callback()).type, "success");
});

test("the complete default prompt is the sole editor system message", async () => {
  const ctx = setup(Response.json(response([message("复杂表述：默认提示词。")])));
  await run(ctx, { stream: false });
  assert.equal(ctx.calls[1].body.messages[0].content, DEFAULT_POLISH_PROMPT_NUMBERS);
  assert.deepEqual(ctx.calls[1].body.messages.map(m => m.role), ["system", "user"]);
  const full = setup(Response.json(response([message("复杂表述：默认提示词。")])),
    undefined, { guardMode: "full" });
  await run(full, { stream: false });
  assert.equal(full.calls[1].body.messages[0].content, DEFAULT_POLISH_PROMPT);
});

test("custom prompt replaces the full default verbatim without changing answer generation", async () => {
  const polishPrompt = "  请保留原意，改成自然的叙述。\n\n只返回正文。 <自定义> 🪶\n";
  const ctx = setup(Response.json(response([message("复杂表述：定制提示词。")])),
    s => s.replace("复杂表述", "清楚解释"), { polishPrompt });
  const request = {
    model: "answer-polish", stream: false, input: "请解释原因",
    instructions: "回答模型原有的指令", temperature: 0.7,
    reasoning: { effort: "ultra" }, service_tier: "priority",
  };
  await run(ctx, request);
  assert.deepEqual(ctx.calls[0].body, { ...request, model: "group/polish-bridge-answer" });
  assert.equal(ctx.calls[1].body.messages[0].content, polishPrompt);
  assert.equal(ctx.calls[1].body.messages.length, 2);
  assert.equal("temperature" in ctx.calls[1].body, false);
  assert.equal("reasoning_effort" in ctx.calls[1].body, false);
});

test("guard modes can keep independent custom prompts", async () => {
  for (const mode of ["full", "numbers", "off"]) {
    const prompt = `${mode} 专用提示词。`;
    const r = response([message("复杂表述：分档提示词。")]);
    const ctx = setup(Response.json(r), s => s, {
      guardMode: mode,
      polishPrompts: { full: "full 专用提示词。", numbers: "numbers 专用提示词。", off: "off 专用提示词。" },
    });
    await run(ctx, { stream: false });
    assert.equal(ctx.calls[1].body.messages[0].content, prompt);
  }
});

test("invalid per-mode prompt options fail before a request is sent", () => {
  assert.throws(() => createPolishFetch({ polishPrompts: [] }), /polish-prompts-required/);
  assert.throws(() => createPolishFetch({ polishPrompts: { off: "" } }), /polish-prompt-required/);
});

test("saved Magpie options reach the auth loader and the next loaded request", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.model === "group/user-answer") return Response.json(response([message("最终答复。")]));
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: "最终答复。" } }] });
  });
  for (const polishPrompt of ["第一份完整提示词。", "第二份提示词。\n保持换行。", DEFAULT_POLISH_PROMPT]) {
    const saved = { answerTarget: "group/user-answer", editorTarget: "group/user-editor", polishPrompt };
    const hooks = await plugin({}, saved);
    const loader = await hooks.auth.loader(() => ({}), { options: { polishPrompt: "旧的供应商元数据" } });
    await run({ fetch: loader.fetch }, { stream: false });
    assert.equal(calls.at(-2).model, saved.answerTarget);
    assert.equal(calls.at(-1).model, saved.editorTarget);
    assert.equal(calls.at(-1).messages[0].content, polishPrompt);
  }
});

test("blank or invalid custom prompts fail explicitly instead of injecting hidden defaults", () => {
  for (const polishPrompt of ["", " \n ", null, 1, {}]) {
    assert.throws(() => createPolishFetch({ polishPrompt }), /polish-prompt-required/);
  }
});

test("custom prompts cannot route tool operations through the editor or bypass content checks", async () => {
  const tool = { type: "function_call", id: "call", name: "write_file", arguments: '{"path":"a.txt"}' };
  const r = response([message("执行工具。"), tool]);
  const ctx = setup(Response.json(r), s => s, { polishPrompt: "请重写全部内容。" });
  assert.deepEqual(await (await run(ctx, { stream: false })).json(), r);
  assert.equal(ctx.calls.length, 1);
  const final = response([message("耗时 30 秒，参考 [文档](https://example.com)。")]);
  const damaged = setup(Response.json(final), () => "耗时 40 秒。", { polishPrompt: "请重写全部内容。" });
  assert.deepEqual(await (await run(damaged, { stream: false })).json(), final);
});

test("streaming: rewrite final text consistently and preserve commentary, reasoning and usage", async () => {
  const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque-signature", summary: [] };
  const comment = message("正在查资料", "commentary", "msg_comment");
  const r = response([reasoning, comment, message("复杂表述：耗时 30 秒。")]);
  const ctx = setup(sse(framesFor(r), true));
  const frames = await collect(await run(ctx, { reasoning: { effort: "high" },
    include: ["reasoning.encrypted_content"], store: false }));
  const done = frames.find(f => f.type === "response.completed").response;
  assert.deepEqual(done.output[0], reasoning);
  assert.deepEqual(done.output[1], comment);
  assert.equal(done.output[2].content[0].text, "清楚解释：耗时 30 秒。");
  assert.deepEqual(done.usage, r.usage);
  assert.equal(done.id, r.id);
  assert.equal(frames.filter(f => f.type === "response.output_text.delta" && f.output_index === 2)
    .map(f => f.delta).join(""), done.output[2].content[0].text);
  assert.equal(frames.find(f => f.type === "response.output_text.done" && f.output_index === 2).text,
    done.output[2].content[0].text);
  assert.equal(frames.find(f => f.type === "response.output_item.done" && f.output_index === 2).item.content[0].text,
    done.output[2].content[0].text);
  assert.deepEqual(frames.map(f => f.sequence_number), frames.map((_, i) => i));
  assert.equal(ctx.calls[0].body.model, "group/polish-bridge-answer");
  assert.deepEqual(ctx.calls[0].body.reasoning, { effort: "high" });
  assert.equal(ctx.calls[0].headers.get("session_id"), "session-fixture");
  assert.equal(ctx.calls[1].body.model, "group/polish-bridge-editor");
  assert.equal("reasoning_effort" in ctx.calls[1].body, false);
  assert.equal("temperature" in ctx.calls[1].body, false);
  assert.equal("max_tokens" in ctx.calls[1].body, false);
  assert.equal(ctx.calls[1].body.messages.length, 2);
  assert.deepEqual(ctx.logs, [["polished"]]);
});

test("streaming in-progress final items are buffered before rewriting", async () => {
  const r = response([message("复杂表述：耗时 30 秒。")]);
  const frames = framesFor(r);
  const added = frames.find(frame => frame.type === "response.output_item.added");
  added.item.status = "in_progress";
  const ctx = setup(sse(frames));
  const output = await collect(await run(ctx));
  const done = output.find(frame => frame.type === "response.completed").response;
  assert.equal(done.output[0].content[0].text, "清楚解释：耗时 30 秒。");
  assert.equal(output.find(frame => frame.type === "response.output_text.done").text,
    "清楚解释：耗时 30 秒。");
  assert.deepEqual(ctx.logs, [["polished"]]);
});

test("a gateway trailing slash is normalized for the provider loader", async () => {
  const hooks = await plugin({}, { gateway: "http://127.0.0.1:3425/" });
  const loaded = await hooks.auth.loader(() => ({}), { options: {} });
  assert.equal(loaded.baseURL, "http://127.0.0.1:3425/v1");
});

test("configured answer and editor targets can use fixed route groups", async () => {
  const r = response([message("复杂表述：来自路由组。")]);
  const ctx = setup(Response.json(r), s => s.replace("复杂表述", "清楚解释"), {
    answerTarget: "group/my-answer-route",
    editorTarget: "group/my-editor-route",
  });
  const result = await (await run(ctx, { stream: false })).json();
  assert.equal(ctx.calls[0].body.model, "group/my-answer-route");
  assert.equal(ctx.calls[1].body.model, "group/my-editor-route");
  assert.equal(result.output[0].content[0].text, "清楚解释：来自路由组。");
});

test("configured targets can use the selected composite model as a template", async () => {
  const r = response([message("复杂表述：模板目标。")]);
  const ctx = setup(Response.json(r), s => s.replace("复杂表述", "清楚解释"), {
    answerTarget: "group/source-{model}",
    editorTarget: "group/editor-{model}",
  });
  await run(ctx, { stream: false });
  assert.equal(ctx.calls[0].body.model, "group/source-answer-polish");
  assert.equal(ctx.calls[1].body.model, "group/editor-answer-polish");
});

test("polish effort is configurable independently from the answer request", async () => {
  const r = response([message("复杂表述：独立强度。")]);
  const ctx = setup(Response.json(r), s => s.replace("复杂表述", "清楚解释"), {
    polishEffort: "high",
  });
  await run(ctx, { stream: false, reasoning: { effort: "medium" } });
  assert.deepEqual(ctx.calls[0].body.reasoning, { effort: "medium" });
  assert.equal(ctx.calls[1].body.reasoning_effort, "high");
});

test("invalid configured targets fail before a request is sent", () => {
  assert.throws(() => createPolishFetch({ answerTarget: "" }), /answer-target/);
  assert.throws(() => createPolishFetch({ editorTarget: "gemini-3.8-flash" }), /editor-target/);
  assert.throws(() => createPolishFetch({ polishEffort: "max" }), /polish-effort/);
});

test("client tool call and its arguments pass through; Gemini is not called", async () => {
  const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "run",
    arguments: '{"command":"printf \\"hello\\""}', status: "completed" };
  const r = response([message("我先执行命令", undefined), call]);
  const ctx = setup(sse(framesFor(r)));
  const frames = await collect(await run(ctx));
  assert.deepEqual(frames.find(f => f.type === "response.completed").response, r);
  assert.equal(ctx.calls.length, 1);
});

test("all known server-side and client-side tool items pass through; Gemini is not called", async () => {
  const toolTypes = [
    "web_search_call", "file_search_call", "code_interpreter_call",
    "mcp_call", "computer_call_output", "function_call_output",
  ];
  for (const type of toolTypes) {
    const r = response([message(`工具阶段：${type}`, undefined), { type, id: `${type}_1` }]);
    const ctx = setup(sse(framesFor(r)));
    const frames = await collect(await run(ctx));
    assert.deepEqual(frames.find(f => f.type === "response.completed").response, r, type);
    assert.equal(ctx.calls.length, 1, type);
  }
});

test("a returned tool result remains intact on the next request", async () => {
  const r = response([message("复杂表述：结果为 42。")]);
  const input = [{ type: "function_call_output", call_id: "call_1", output: '{"value":42}' }];
  const ctx = setup(Response.json(r));
  const res = await run(ctx, { stream: false, input });
  assert.deepEqual(ctx.calls[0].body.input, input);
  assert.equal((await res.json()).output[0].content[0].text, "清楚解释：结果为 42。");
});

for (const [label, edit] of [
  ["network error", new Error("network-failed")],
  ["provider error", new Response("unavailable", { status: 503 })],
  ["changed numeral", s => s.replace("30", "40")],
  ["empty result", () => ""],
  ["missing code placeholder", () => "代码已经删掉。"],
]) {
  test(`fallback preserves the complete original for ${label}`, async () => {
    const r = response([message("复杂表述：耗时 30 秒。\n```sh\nprintf 'hi'\n```")]);
    const ctx = setup(sse(framesFor(r)), edit);
    const frames = await collect(await run(ctx));
    assert.deepEqual(frames.find(f => f.type === "response.completed").response, r);
    assert.equal(frames.filter(f => f.type === "response.output_text.delta").map(f => f.delta).join(""),
      r.output[0].content[0].text);
    assert.equal(ctx.logs[0][0], "fallback");
  });
}

test("JSON-schema output bypasses editing", async () => {
  const r = response([message('{"value":42}')]);
  const ctx = setup(sse(framesFor(r)));
  const frames = await collect(await run(ctx, { text: { format: { type: "json_schema", name: "value",
    schema: { type: "object" } } } }));
  assert.deepEqual(frames.find(f => f.type === "response.completed").response, r);
  assert.equal(ctx.calls.length, 1);
});

test("an interrupted upstream response does not invoke Gemini", async () => {
  const frames = framesFor(response([message("未完成的复杂表述")])).slice(0, -1);
  const ctx = setup(sse(frames));
  const actual = await collect(await run(ctx));
  assert.deepEqual(actual, frames);
  assert.equal(ctx.calls.length, 1);
});

test("compaction is passed through without editing", async () => {
  const opaque = { id: "cmp_1", output: [{ type: "compaction", encrypted_content: "opaque" }] };
  const ctx = setup(Response.json(opaque));
  const res = await ctx.fetch("http://localhost/v1/responses/compact", { method: "POST",
    body: JSON.stringify({ model: "answer-polish", input: [] }) });
  assert.deepEqual(await res.json(), opaque);
  assert.equal(ctx.calls.length, 1);
});

test("code, URLs, citation markers and numerical facts survive reordering", () => {
  const original = "复杂表述 30 秒。[链接](https://example.com/a)\n```js\nconst n = 42;\n```\nciteturn0search0";
  const protectedText = protect(original);
  assert.equal(protectedText.restore(protectedText.text.replace("复杂表述", "清楚解释")).text,
    original.replace("复杂表述", "清楚解释"));
});

test("rich links, formulas, directives, and outer whitespace survive editing", () => {
  const original = "\n请查看 <https://example.com/a>、file:///tmp/report.md 和 `npm test`。\n"
    + "[邮件](mailto:team@example.com) $$x^2 + y^2 = z^2$$\n"
    + "::codex-annotation{index=\"1\"}\n";
  const held = protect(original);
  assert.equal(held.text.includes("https://example.com/a"), false);
  assert.equal(held.text.includes("file:///tmp/report.md"), false);
  assert.equal(held.text.includes("x^2 + y^2"), false);
  const edited = held.restore(held.text.replace("请查看", "请直接查看"));
  assert.equal(edited.text, original.replace("请查看", "请直接查看"));
});

test("long closing fences and unfinished code blocks remain protected", () => {
  for (const code of ["```js\nconst x = 1;\n````", "~~~sh\nprintf 'hi'\n~~~~", "```js\nconst x = 1;"]) {
    const original = "复杂表述\n" + code;
    const held = protect(original);
    assert.equal(held.text.includes("const"), false);
    assert.equal(held.text.includes("printf"), false);
    assert.equal(held.restore(held.text.replace("复杂表述", "清楚解释")).text,
      original.replace("复杂表述", "清楚解释"));
  }
});

test("Unicode citation offsets follow the protected citation after editing", () => {
  const original = "😀先说复杂背景，再说来源。";
  const chars = [...original];
  const start = chars.indexOf("来");
  const annotation = { type: "url_citation", start_index: start, end_index: start + 2,
    url: "https://example.com", title: "来源" };
  const held = protect(original, [annotation]);
  const edited = held.restore(held.text.replace("😀先说复杂背景，再说", "😀直接说明"));
  assert.equal(edited.text, "😀直接说明来源。");
  assert.equal([...edited.text].slice(edited.annotations[0].start_index,
    edited.annotations[0].end_index).join(""), "来源");
});

test("cancelling a streaming response aborts the upstream", async () => {
  let upstreamSignal;
  const wrapped = createPolishFetch({}, {
    fetch: async (_url, init) => {
      upstreamSignal = init.signal;
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('data: {"type":"response.created","sequence_number":0}\n\n'));
          init.signal.addEventListener("abort", () => c.error(init.signal.reason), { once: true });
        },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const res = await wrapped("http://localhost/v1/responses", {
    method: "POST", body: JSON.stringify({ model: "answer-polish", stream: true }),
  });
  const reader = res.body.getReader();
  await reader.read();
  await reader.cancel("user-cancelled");
  assert.equal(upstreamSignal.aborted, true);
});

test("simultaneous requests do not share response buffers", async () => {
  const a = setup(sse(framesFor(response([message("复杂表述 A 30")]))));
  const b = setup(sse(framesFor(response([message("复杂表述 B 40")]))));
  const [af, bf] = await Promise.all([run(a).then(collect), run(b).then(collect)]);
  assert.equal(af.at(-1).response.output[0].content[0].text, "清楚解释 A 30");
  assert.equal(bf.at(-1).response.output[0].content[0].text, "清楚解释 B 40");
});
