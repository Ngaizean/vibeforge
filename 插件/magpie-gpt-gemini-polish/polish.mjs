import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolvePolishPrompt } from "./prompt.mjs";
export { DEFAULT_POLISH_PROMPT as STYLE } from "./prompt.mjs";

const numeralPattern = /[+-]?\d+(?:[.,]\d+)*(?:[eE][+-]?\d+)?(?:%|％)?/g;
const numeralTokens = s => {
  if (typeof s !== "string") return [];
  // Ordered-list markers and numbered headings are structure. A leading minus
  // without a following space remains a signed factual number.
  const structure = /^\s*(?:(?:#{1,6}\s+)|(?:[-*+]\s+))?\d{1,3}[.)、]\s+/gm;
  return s.replace(structure, "").match(numeralPattern) ?? [];
};
// Numerals compare by canonical decimal value, so formatting drift (1,234 vs
// 1234, 98.50% vs 98.5%, 50% vs 50％) passes without converting large values
// through JavaScript Number, which would lose precision above 2^53. A grouped
// separator has a three-digit tail, a nonzero first group, and groups of at
// most three digits. Other separators are decimal points.
const numeralKey = token => {
  const match = /^([+-]?)(\d+(?:[.,]\d+)*)(?:[eE]([+-]?\d+))?(%|％)?$/.exec(token);
  if (!match) return { num: token, unit: "" };
  const parts = match[2].split(/[.,]/);
  const separators = [...match[2].matchAll(/[.,]/g)].map(item => item[0]);
  const tail = parts.at(-1);
  const sameSeparator = separators.every(separator => separator === separators[0]);
  const thousands = parts.length > 1 && sameSeparator && parts[0] !== "0" && tail.length === 3 &&
    parts.slice(0, -1).every(part => part.length >= 1 && part.length <= 3);
  let integer, fraction;
  if (thousands) {
    integer = parts.join("");
    fraction = "";
  } else if (parts.length === 1) {
    integer = parts[0];
    fraction = "";
  } else {
    integer = parts.slice(0, -1).join("");
    fraction = tail;
  }
  integer = integer.replace(/^0+(?=\d)/, "") || "0";
  fraction = fraction.replace(/0+$/, "");
  const exponent = Number(match[3] ?? 0);
  if (Number.isInteger(exponent) && exponent !== 0) {
    const digits = `${integer}${fraction}`.replace(/^0+(?=\d)/, "") || "0";
    const decimalAt = integer.length + exponent;
    if (decimalAt <= 0) {
      integer = "0";
      fraction = `${"0".repeat(-decimalAt)}${digits}`;
    } else if (decimalAt >= digits.length) {
      integer = `${digits}${"0".repeat(decimalAt - digits.length)}`;
      fraction = "";
    } else {
      integer = digits.slice(0, decimalAt);
      fraction = digits.slice(decimalAt);
    }
  }
  integer = integer.replace(/^0+(?=\d)/, "") || "0";
  fraction = fraction.replace(/0+$/, "");
  const zero = integer === "0" && !fraction;
  const sign = match[1] === "-" && !zero ? "-" : "";
  return {
    num: `${sign}${integer}${fraction ? `.${fraction}` : ""}`,
    unit: match[4] === "％" ? "%" : match[4] ?? "",
  };
};
const placeholderCounts = text => {
  const counts = new Map();
  for (const match of text.matchAll(/⟦KEEP_[^\n]*?⟧/g)) {
    counts.set(match[0], (counts.get(match[0]) ?? 0) + 1);
  }
  return counts;
};
const diffNumerals = (before, after) => {
  // The two directions have different semantics, matching how compression and
  // lying differ. Losing is measured by distinct values: a faithful
  // compression may say "任务 128" three times where the original said it
  // eighteen, but a value nowhere in the draft is a lost fact. Inventing is
  // measured by occurrences: every mention beyond the original count is an
  // invention, even when the value already existed elsewhere — "每个槽位是
  // 48 字节" rewritten as "每个槽位是 64 字节" must fail when 64 also
  // appears somewhere else.
  const key = raw => {
    const k = numeralKey(raw);
    return `${k.unit}|${k.num}`;
  };
  const count = tokens => {
    const m = new Map();
    for (const raw of tokens) {
      const k = key(raw);
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    return m;
  };
  const a = count(before);
  const removed = [];
  for (const k of a.keys()) {
    if (!(count(after).get(k) > 0)) removed.push(before.find(raw => key(raw) === k));
  }
  const added = [];
  const remaining = new Map(a);
  for (const raw of after) {
    const k = key(raw);
    const left = remaining.get(k) ?? 0;
    if (left > 0) remaining.set(k, left - 1);
    else added.push(raw);
  }
  return { added, removed };
};

// What a rejected draft is told on its next pass: the exact violations and
// the rule, so one more attempt can fix them. A reason with no notice cannot
// be fixed by asking again (unsupported-annotation is structural, not prose).
function rejectionFeedback(reason, details) {
  switch (reason) {
    case "numbers-changed": {
      const parts = [];
      if (details?.removed?.length) parts.push(`丢失或改写了数值：${details.removed.join("、")}`);
      if (details?.added?.length) parts.push(`新增了原文没有的数值：${details.added.join("、")}`);
      return `数字校验未通过（${parts.join("；")}）。原文出现的每个数值都必须在稿中出现：不得改写、删除或四舍五入；同一数值重复提到的次数可以随叙述合并减少，但不能一个都不剩。`;
    }
    case "protected-content-changed":
      return `⟦KEEP_...⟧ 占位符校验未通过：占位符 ${details?.token ?? ""} 出现了 ${details?.count ?? 0} 次（要求恰好一次）。占位符代表代码、链接等不可改动内容，必须逐字保留。`;
    case "unknown-placeholder":
      return `润色稿残留了占位符 ${details?.sample ?? "⟦KEEP...⟧"}。不得新增、改写或遗留任何占位符。`;
    case "empty-polish":
      return "上一稿是空的。请输出润色后的答复正文。";
    case "editor-incomplete":
      return "上一稿输出被截断。请输出完整正文，可以更精简。";
    case "editor-timeout":
      return "上一轮编辑请求超时。请直接重新输出完整的润色正文，不要解释请求失败。";
    case "editor-http-error":
    case "editor-network-error":
      return "上一轮编辑请求没有成功。请直接重新输出完整的润色正文，不要解释请求失败。";
    default:
      return "";
  }
}

function editorErrorReason(error) {
  if (error?.name === "TimeoutError") return "editor-timeout";
  if (typeof error?.message === "string" && /^editor-http-\d+$/.test(error.message)) {
    return "editor-http-error";
  }
  if (error?.name === "AbortError") return "editor-aborted";
  return "editor-network-error";
}

// Debug capture is opt-in and must never affect the response. lengthRatio is
// observability for the compression stance, never a rejection rule.
async function captureRejection(options, { reason, attempt, editor, question, original, masked, draft, details }) {
  try {
    if (!options.debugRejections) return;
    const dir = options.debugDir || join(homedir(), ".config", "magpie", "polish-debug");
    const time = new Date();
    const file = join(dir, [
      time.toISOString().replace(/:/g, "-"), randomBytes(3).toString("hex"),
      String(reason).replace(/[^a-zA-Z-]+/g, "-") || "rejection",
    ].join("-")) + ".json";
    await mkdir(dir, { recursive: true });
    const ratio = typeof draft === "string" && masked ? draft.length / masked.length : null;
    await writeFile(file, JSON.stringify({
      time: time.toISOString(), reason, attempt, editor, editorTarget: options.editorTarget,
      question, original, masked, draft, lengthRatio: ratio == null ? null : Number(ratio.toFixed(3)),
      details,
    }, null, 2));
  } catch {}
}

// Protect executable and addressable content mechanically. Annotation offsets
// are handled as character positions rather than JavaScript UTF-16 offsets.
export function protect(text, annotations = [], options = {}) {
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
    /⟦KEEP_[^\n]*?⟧/g,
    /\uE200[^\uE201]*\uE201/g,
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
        if (edited.split(r.token).length !== 2) {
          const error = new Error("protected-content-changed");
          error.details = { token: r.token, count: edited.split(r.token).length - 1 };
          throw error;
        }
      }
      let restored = edited;
      const locations = new Map();
      // Replace in the order the editor returned; offsets refer to the final text.
      for (const r of [...ranges].sort((a, b) => edited.indexOf(a.token) - edited.indexOf(b.token))) {
        const at = restored.indexOf(r.token);
        locations.set(r, at);
        restored = restored.slice(0, at) + r.value + restored.slice(at + r.token.length);
      }
      const expectedPlaceholders = new Map();
      for (const r of ranges) {
        for (const [token, count] of placeholderCounts(r.value)) {
          expectedPlaceholders.set(token, (expectedPlaceholders.get(token) ?? 0) + count);
        }
      }
      const actualPlaceholders = placeholderCounts(restored);
      const placeholderKeys = new Set([
        ...expectedPlaceholders.keys(), ...actualPlaceholders.keys(),
      ]);
      const mismatchedPlaceholder = [...placeholderKeys].find(token =>
        (expectedPlaceholders.get(token) ?? 0) !== (actualPlaceholders.get(token) ?? 0));
      if (restored.includes(prefix) || mismatchedPlaceholder) {
        const error = new Error("unknown-placeholder");
        error.details = { sample: mismatchedPlaceholder ?? `⟦${prefix}…⟧` };
        throw error;
      }
      // List numbering may change with formatting; factual numerals may not.
      // Lost or altered values always fail. Invented values fail too, unless
      // allowAddedNumerals says added explanatory numbers are welcome.
      const { added, removed } = diffNumerals(numeralTokens(text), numeralTokens(restored));
      if (removed.length || (added.length && !options.allowAddedNumerals)) {
        const error = new Error("numbers-changed");
        error.details = { added, removed };
        throw error;
      }
      const updated = annotations.map(a => {
        if (!Number.isInteger(a.start_index) || !Number.isInteger(a.end_index)) return a;
        const start = toUTF16(a.start_index), end = toUTF16(a.end_index);
        const r = ranges.find(r => r.start <= start && r.end >= end);
        if (!r) {
          const error = new Error("unsupported-annotation");
          error.details = { start_index: a.start_index, end_index: a.end_index };
          throw error;
        }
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
  const mode = options.guardMode;
  const held = mode === "full" ? protect(part.text, part.annotations, options) : null;
  const masked = held ? held.text : part.text;
  const system = { role: "system", content: resolvePolishPrompt(
    options.polishPrompt, mode, options.polishPrompts) };
  // The editor first, then polishRetries more passes with the exact
  // violations spelled out, then a fallback editor once if one is set.
  const retries = Math.max(0, Math.trunc(Number(options.polishRetries) || 0));
  const attempts = Array.from({ length: 1 + retries }, () => options.editorTarget);
  const fallback = options.fallbackEditorTarget;
  if (fallback && fallback !== options.editorTarget) attempts.push(fallback);
  let feedback = "";
  let last;
  for (let attempt = 0; attempt < attempts.length; attempt++) {
    const target = attempts[attempt];
    const payload = { 用户问题: question, 待润色答复: masked };
    if (feedback) payload.上一稿的问题 = feedback;
    const editorBody = { model: target, stream: false, messages: [system,
      { role: "user", content: JSON.stringify(payload) }] };
    if (options.polishEffort !== "provider") {
      editorBody.reasoning_effort = options.polishEffort;
    }

    let draft;
    try {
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
      const choice = (await response.json()).choices?.[0];
      draft = choice?.message?.content;
      if (choice?.finish_reason !== "stop") throw new Error("editor-incomplete");

      if (mode === "off") {
        // Off trusts the editor's prose completely; only a blank draft falls
        // back, and annotations cannot survive an unguarded rewrite.
        if (typeof draft !== "string" || !draft.trim()) throw new Error("empty-polish");
        return { ...part, text: draft, annotations: [] };
      }
      if (held) return { ...part, ...held.restore(draft) };
      // Numbers mode: the editor saw the raw answer, so prose and illustrative
      // diagrams may be rewritten freely — only the numeral facts are guarded.
      if (typeof draft !== "string" || !draft.trim()) throw new Error("empty-polish");
      const { added, removed } = diffNumerals(numeralTokens(part.text), numeralTokens(draft));
      if (removed.length || (added.length && !options.allowAddedNumerals)) {
        const error = new Error("numbers-changed");
        error.details = { added, removed };
        throw error;
      }
      return { ...part, text: draft, annotations: [] };
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      const reason = ["editor-incomplete", "empty-polish", "numbers-changed",
        "protected-content-changed", "unknown-placeholder", "unsupported-annotation"]
        .includes(error.message) ? error.message : editorErrorReason(error);
      await captureRejection(options, {
        reason, attempt, editor: target, question,
        original: part.text, masked, draft, details: error.details,
      });
      feedback = rejectionFeedback(reason, error.details);
      // Structural failures cannot be fixed by another editor pass. A transport
      // failure should move to a configured fallback immediately, instead of
      // spending another timeout on the same unresponsive target.
      if (reason === "unsupported-annotation") throw error;
      if (["editor-timeout", "editor-http-error", "editor-network-error"].includes(reason) &&
          target === options.editorTarget && options.fallbackEditorTarget) {
        const fallbackIndex = attempts.lastIndexOf(options.fallbackEditorTarget);
        if (fallbackIndex > attempt) attempt = fallbackIndex - 1;
      }
      last = Object.assign(new Error(reason), { cause: error, details: error.details });
    }
  }
  throw last ?? new Error("empty-polish");
}
