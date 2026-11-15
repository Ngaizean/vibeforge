import { randomBytes } from "node:crypto";
import { resolvePolishPrompt } from "./prompt.mjs";
export { DEFAULT_POLISH_PROMPT as STYLE } from "./prompt.mjs";

// Protect executable and addressable content mechanically. Annotation offsets
// are handled as character positions rather than JavaScript UTF-16 offsets.
export function protect(text, annotations = []) {
  let prefix;
  do prefix = `KEEP_${randomBytes(6).toString("hex")}_`;
  while (text.includes(prefix));
  const spans = [];
  const toUTF16 = n => [...text].slice(0, n).join("").length;
  for (const a of annotations) {
    if (Number.isInteger(a.start_index) && Number.isInteger(a.end_index) &&
        a.start_index >= 0 && a.end_index > a.start_index && a.end_index <= [...text].length) {
      spans.push({ start: toUTF16(a.start_index), end: toUTF16(a.end_index) });
    }
  }
  // Closing fences may be longer than opening fences. An unfinished code
  // block is also protected through the end of the answer.
  let fence;
  for (const line of text.matchAll(/^.*(?:\n|$)/gm)) {
    const match = /^[ \t]*(`{3,}|~{3,})(.*)\r?\n?$/.exec(line[0]);
    if (!match) continue;
    if (!fence) fence = { start: line.index, mark: match[1][0], length: match[1].length };
    else if (match[1][0] === fence.mark && match[1].length >= fence.length && !match[2].trim()) {
      spans.push({ start: fence.start, end: line.index + line[0].trimEnd().length });
      fence = undefined;
    }
  }
  if (fence) spans.push({ start: fence.start, end: text.length });
  const patterns = [
    /`+[^`\n]+`+/g,
    /!?\[[^\]\n]*\]\([^\n]*?\)/g,
    /<(?:(?:https?|mailto):[^>\n]+)>/g,
    /(?:https?|file):\/\/[^\s<>"）]+/g,
    /\bmailto:[^\s<>"）]+/g,
    /\bwww\.[^\s<>"）]+/g,
    /[^]*/g,
    /【[^】\n]+】/g,
    /^::[a-z][\w-]*\{[^\n]*\}$/gm,
    /\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$\$[\s\S]*?\$\$/g,
  ];
  for (const pattern of patterns) {
    for (const m of text.matchAll(pattern)) spans.push({ start: m.index, end: m.index + m[0].length });
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const ranges = [];
  for (const s of spans) {
    const last = ranges.at(-1);
    if (last && s.start < last.end) last.end = Math.max(last.end, s.end);
    else ranges.push({ ...s });
  }
  let cursor = 0, masked = "";
  for (const [i, r] of ranges.entries()) {
    r.token = `⟦${prefix}${i}⟧`;
    r.value = text.slice(r.start, r.end);
    masked += text.slice(cursor, r.start) + r.token;
    cursor = r.end;
  }
  masked += text.slice(cursor);
  return {
    text: masked,
    restore(edited) {
      if (typeof edited !== "string" || !edited.trim()) throw new Error("empty-polish");
      for (const r of ranges) {
        if (edited.split(r.token).length !== 2) throw new Error("protected-content-changed");
      }
      let restored = edited;
      const locations = new Map();
      // Replace in the order the editor returned; offsets refer to the final text.
      for (const r of [...ranges].sort((a, b) => edited.indexOf(a.token) - edited.indexOf(b.token))) {
        const at = restored.indexOf(r.token);
        locations.set(r, at);
        restored = restored.slice(0, at) + r.value + restored.slice(at + r.token.length);
      }
      if (restored.includes(prefix) || /⟦KEEP_[^\n]*?⟧/.test(restored)) throw new Error("unknown-placeholder");
      // List numbering may change with formatting; factual numerals must not.
      const numerals = s => (s.replace(/^\s*\d+[.)、]\s+/gm, "")
        .match(/\d+(?:[.,]\d+)*(?:%|％)?/g) ?? []).sort().join("|");
      if (numerals(text) !== numerals(restored)) throw new Error("numbers-changed");
      const updated = annotations.map(a => {
        if (!Number.isInteger(a.start_index) || !Number.isInteger(a.end_index)) return a;
        const start = toUTF16(a.start_index), end = toUTF16(a.end_index);
        const r = ranges.find(r => r.start <= start && r.end >= end);
        if (!r) throw new Error("unsupported-annotation");
        const newStart = locations.get(r) + start - r.start;
        const newEnd = locations.get(r) + end - r.start;
        return {
          ...a,
          start_index: [...restored.slice(0, newStart)].length,
          end_index: [...restored.slice(0, newEnd)].length,
        };
      });
      return { text: restored, annotations: updated };
    },
  };
}

export function lastQuestion(body) {
  const input = body.input ?? body.messages;
  if (typeof input === "string") return input.slice(-24000);
  for (const item of [...(input ?? [])].reverse()) {
    if (item.role !== "user") continue;
    const text = (typeof item.content === "string" ? item.content :
      (item.content ?? []).filter(p => ["text", "input_text"].includes(p.type))
      .map(p => p.text ?? "").join("\n")).slice(-24000);
    if (text.trim()) return text;
  }
  return "";
}

export function structured(body) {
  const format = body.text?.format?.type ?? body.response_format?.type;
  return format && format !== "text";
}

export async function polishPart(part, question, options, signal, fetcher) {
  const held = protect(part.text, part.annotations);
  const editorBody = {
    model: options.editorTarget,
    stream: false,
    messages: [
      { role: "system", content: resolvePolishPrompt(options.polishPrompt) },
      { role: "user", content: JSON.stringify({ 用户问题: question, 待润色答复: held.text }) },
    ],
  };
  if (options.polishEffort !== "provider") {
    editorBody.reasoning_effort = options.polishEffort;
  }
  const response = await fetcher(`${options.gateway}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer magpie",
      "x-polish-stage": "editor" },
    body: JSON.stringify(editorBody),
    signal: AbortSignal.any([signal, AbortSignal.timeout(options.polishTimeoutSeconds * 1000)]),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`editor-http-${response.status}`);
  }
  const data = await response.json();
  const choice = data.choices?.[0];
  if (choice?.finish_reason !== "stop") throw new Error("editor-incomplete");
  return { ...part, ...held.restore(choice.message?.content) };
}
