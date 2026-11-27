import { polishPart, lastQuestion, structured } from "./polish.mjs";
import { validatePolishPrompts } from "./prompt.mjs";

export const PROVIDER = "gpt-gemini-polish";
export const DEFAULTS = {
  gateway: "http://127.0.0.1:3425",
  answerTarget: "group/polish-bridge-answer",
  editorTarget: "group/polish-bridge-editor",
  polishEffort: "provider",
  polishTimeoutSeconds: 180,
  polishRetries: 1,
  guardMode: "numbers",
  allowAddedNumerals: false,
  fallbackEditorTarget: "",
  debugRejections: false,
  debugDir: "",
};
const MODELS = new Set(["answer-polish"]);
const POLISH_EFFORTS = new Set(["provider", "low", "medium", "high"]);
const encoder = new TextEncoder();
const TOOL_ITEM_TYPES = new Set([
  "function_call", "custom_tool_call", "computer_call", "local_shell_call",
  "shell_call", "apply_patch_call", "mcp_approval_request",
  "web_search_call", "file_search_call", "code_interpreter_call",
  "mcp_call", "computer_call_output", "function_call_output",
]);
const isToolItem = item => {
  const type = item?.type;
  return typeof type === "string" &&
    (TOOL_ITEM_TYPES.has(type) || /(?:^|_)(?:call|tool)(?:_|$)/.test(type));
};
const isPotentialCandidate = item => item?.type === "message" && item.role === "assistant" &&
  (!item.phase || item.phase === "final_answer");
const isCandidate = item => isPotentialCandidate(item) &&
  (!item.status || item.status === "completed");

function targetTemplate(value, kind) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${kind}-target-required`);
  const target = value.trim();
  if (!/^[^\s/]+\/\S+$/.test(target)) throw new Error(`${kind}-target-invalid`);
  return target;
}

export function resolveTarget(value, model, kind) {
  const target = targetTemplate(value, kind).replaceAll("{model}", model);
  if (!/^[^\s/]+\/\S+$/.test(target)) throw new Error(`${kind}-target-invalid`);
  return target;
}

export function normalizeGateway(value) {
  const gateway = new URL(value);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(gateway.hostname) ||
      gateway.protocol !== "http:" || gateway.username || gateway.password ||
      gateway.pathname !== "/") {
    throw new Error("gateway-must-be-local");
  }
  return gateway.origin;
}

async function transformResponse(response, body, options, signal, fetcher, log) {
  if (response.status !== "completed" || structured(body) ||
      response.output?.some(isToolItem)) return response;
  const candidates = (response.output ?? []).filter(isCandidate);
  // A final answer normally has one text part. Multiple parts carry boundaries
  // the editor must not collapse, so each keeps its identity and annotations.
  if (!candidates.some(m => m.content?.some(p => p.type === "output_text" && p.text?.trim()))) return response;
  const result = structuredClone(response);
  try {
    for (const item of result.output.filter(isCandidate)) {
      for (let i = 0; i < item.content.length; i++) {
        const part = item.content[i];
        if (part.type === "output_text" && part.text?.trim()) {
          item.content[i] = await polishPart(part, lastQuestion(body), options, signal, fetcher);
        }
      }
    }
    log("polished");
    return result;
  } catch (error) {
    if (signal.aborted) throw signal.reason;
    // Deliberately do not log prompts, replies, tokens or upstream error bodies.
    log("fallback", error.name === "TimeoutError" ? "editor-timeout" : error.message);
    return response;
  }
}

export async function* readSSE(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  const parse = raw => {
    const data = raw.split("\n").filter(l => l.startsWith("data:"))
      .map(l => l.slice(5).trimStart()).join("\n");
    let json;
    try { json = JSON.parse(data); } catch {}
    return { raw: raw + "\n\n", data, json };
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += done ? decoder.decode() : decoder.decode(value, { stream: true });
      // Preserve a trailing CR until the next chunk, where its LF may arrive.
      let boundary;
      while ((boundary = /\r?\n\r?\n/.exec(pending))) {
        const raw = pending.slice(0, boundary.index).replace(/\r\n/g, "\n");
        pending = pending.slice(boundary.index + boundary[0].length);
        yield parse(raw);
      }
      if (done) break;
    }
    if (pending.trim()) yield parse(pending.replace(/\r\n/g, "\n"));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function rewriteEvents(events, result) {
  const firstDelta = new Set();
  const items = result.output ?? [];
  const itemFor = e => items[e.output_index] ?? items.find(i => i.id === e.item_id);
  const out = [];
  for (const frame of events) {
    const original = frame.json;
    if (!original) { out.push(frame); continue; }
    const e = structuredClone(original);
    const item = itemFor(e);
    const part = item?.content?.[e.content_index];
    if (isCandidate(item) && part?.type === "output_text") {
      const key = `${e.output_index}:${e.content_index}`;
      if (e.type === "response.output_text.delta") {
        if (firstDelta.has(key)) continue;
        firstDelta.add(key);
        e.delta = part.text;
        delete e.logprobs;
      } else if (e.type === "response.output_text.done") {
        e.text = part.text;
        delete e.logprobs;
      } else if (e.type === "response.content_part.done") {
        e.part = part;
      } else if (e.type === "response.content_part.added" && e.part?.text) {
        e.part = { ...part, text: "", annotations: [] };
      } else if (e.type === "response.output_text.annotation.added") {
        e.annotation = part.annotations?.[e.annotation_index] ?? e.annotation;
      }
    }
    if (e.type === "response.output_item.done" && isCandidate(item)) e.item = item;
    if (e.type === "response.output_item.added" && isCandidate(item) && e.item?.content?.length) {
      e.item = { ...e.item, content: [] };
    }
    if (e.type === "response.completed") e.response = result;
    out.push({ ...frame, json: e });
  }
  return out;
}

function streamResponse(upstream, body, options, controller, fetcher, log) {
  const signal = controller.signal;
  let ended = false;
  let cancelled = false;
  let heartbeat;
  const stream = new ReadableStream({
    async start(output) {
      let sequence = 0, buffered = null, bytes = 0, bypass = structured(body);
      const emit = frame => {
        if (!frame.json) output.enqueue(encoder.encode(frame.raw));
        else {
          const event = { ...frame.json };
          if ("sequence_number" in event) event.sequence_number = sequence++;
          output.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
        }
      };
      // Keep the connection responsive while GPT or Gemini is generating.
      heartbeat = setInterval(() => {
        if (!ended && !cancelled) output.enqueue(encoder.encode(": gpt-gemini-polish\n\n"));
      }, 10000);
      heartbeat.unref?.();
      try {
        for await (const frame of readSSE(upstream.body)) {
          signal.throwIfAborted();
          const event = frame.json;
          if (!bypass && buffered === null &&
              ((event?.type === "response.output_item.added" && isPotentialCandidate(event.item)) ||
               event?.type === "response.completed")) buffered = [];
          if (buffered === null) { emit(frame); continue; }
          buffered.push(frame);
          bytes += encoder.encode(frame.raw).byteLength;
          if (bytes > 32 * 1024 * 1024) {
            log("fallback", "response-buffer-limit");
            for (const f of buffered) emit(f);
            buffered = null; bypass = true;
          } else if (event?.type === "response.completed") {
            const result = await transformResponse(event.response, body, options, signal, fetcher, log);
            for (const f of result === event.response ? buffered : rewriteEvents(buffered, result)) emit(f);
            buffered = null; bypass = true;
          }
        }
        if (buffered) for (const f of buffered) emit(f);
        ended = true;
        if (!cancelled) output.close();
      } catch (error) {
        ended = true;
        if (!cancelled) output.error(error);
      } finally {
        ended = true;
        clearInterval(heartbeat);
      }
    },
    cancel(reason) {
      cancelled = true;
      ended = true;
      clearInterval(heartbeat);
      controller.abort(reason);
    },
  });
  return new Response(stream, { status: upstream.status, headers: {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    "x-accel-buffering": "no",
  } });
}

export function createPolishFetch(settings = {}, dependencies = {}) {
  const options = { ...DEFAULTS, ...settings };
  options.gateway = normalizeGateway(options.gateway);
  options.polishTimeoutSeconds = Math.max(10, Math.min(600, Number(options.polishTimeoutSeconds) || 180));
  options.polishRetries = Math.max(0, Math.min(2, Number.isFinite(Number(options.polishRetries))
    ? Math.trunc(Number(options.polishRetries)) : 1));
  const GUARD_MODES = new Set(["full", "numbers", "off"]);
  options.guardMode = GUARD_MODES.has(options.guardMode) ? options.guardMode : "numbers";
  if (options.polishPrompts === undefined && options.polishPrompt !== undefined &&
      (typeof options.polishPrompt !== "string" || !options.polishPrompt.trim())) {
    throw new Error("polish-prompt-required");
  }
  validatePolishPrompts(options.polishPrompts);
  options.allowAddedNumerals = options.allowAddedNumerals === true;
  options.fallbackEditorTarget = typeof options.fallbackEditorTarget === "string"
    ? options.fallbackEditorTarget.trim() : "";
  if (options.fallbackEditorTarget) targetTemplate(options.fallbackEditorTarget, "fallback-editor");
  options.debugRejections = options.debugRejections === true;
  options.debugDir = typeof options.debugDir === "string" ? options.debugDir.trim() : "";
  if (!POLISH_EFFORTS.has(options.polishEffort)) throw new Error("polish-effort-invalid");
  targetTemplate(options.answerTarget, "answer");
  targetTemplate(options.editorTarget, "editor");
  const fetcher = dependencies.fetch ?? globalThis.fetch;
  const log = dependencies.log ?? ((status, reason = "") =>
    console.error(`[gpt-gemini-polish] ${status}${reason ? ` (${reason})` : ""}`));
  return async (input, init = {}) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (!["/v1/responses", "/responses", "/v1/responses/compact", "/responses/compact"].includes(path)) {
      return Response.json({ error: { message: "This provider requires the Responses API." } }, { status: 400 });
    }
    const body = await request.json();
    const model = body.model?.replace(`${PROVIDER}/`, "");
    if (!MODELS.has(model)) return Response.json({ error: { message: "Unknown composite model." } }, { status: 400 });
    const requestOptions = {
      ...options,
      answerTarget: resolveTarget(options.answerTarget, model, "answer"),
      editorTarget: resolveTarget(options.editorTarget, model, "editor"),
      fallbackEditorTarget: options.fallbackEditorTarget
        ? resolveTarget(options.fallbackEditorTarget, model, "fallback-editor") : "",
    };
    const controller = new AbortController();
    const abort = () => controller.abort(request.signal.reason);
    if (request.signal.aborted) abort();
    else request.signal.addEventListener("abort", abort, { once: true });
    const headers = new Headers({ "content-type": "application/json", authorization: "Bearer magpie" });
    const session = request.headers.get("x-polish-session");
    if (session) headers.set("session_id", session);
    headers.set("x-polish-stage", "gpt");
    const upstream = await fetcher(`${options.gateway}${path.startsWith("/v1/") ? path : `/v1${path}`}`, {
      method: "POST", headers, body: JSON.stringify({ ...body, model: requestOptions.answerTarget }),
      signal: controller.signal,
    });
    if (!upstream.ok || path.endsWith("/compact")) return upstream;
    if (upstream.headers.get("content-type")?.includes("text/event-stream")) {
      return streamResponse(upstream, body, requestOptions, controller, fetcher, log);
    }
    const response = await upstream.json();
    const result = await transformResponse(response, body, requestOptions, controller.signal, fetcher, log);
    return Response.json(result, { status: upstream.status });
  };
}
