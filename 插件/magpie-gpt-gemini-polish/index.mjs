import { createPolishFetch, PROVIDER, DEFAULTS } from "./transport.mjs";

const models = {
  "answer-polish": {
    name: "Answer Polish",
    context: 272000,
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
  },
};

const targetOptions = [
  {
    key: "answerTarget",
    label: "答复生成目标",
    description: "生成待润色答复的 Magpie 模型或路由组。可用 {model} 引用当前组合模型名。",
    default: DEFAULTS.answerTarget,
    labels: { zh: "答复生成目标" },
    descriptions: { zh: "生成待润色答复的 Magpie 模型或路由组。可用 {model} 引用当前组合模型名。" },
  },
  {
    key: "editorTarget",
    label: "答复润色目标",
    description: "整理最终答复的 Magpie 模型或路由组，必须支持文本编辑请求。",
    default: DEFAULTS.editorTarget,
    labels: { zh: "答复润色目标" },
    descriptions: { zh: "整理最终答复的 Magpie 模型或路由组，必须支持文本编辑请求。" },
  },
  {
    key: "autoCaptureAnswerModels",
    label: "自动纳入后续答复模型",
    description: "由初始化器控制是否把以后新增的答复供应商模型自动加入答复生成池。",
    default: false,
    labels: { zh: "自动纳入后续答复模型" },
    descriptions: { zh: "由初始化器控制是否把以后新增的答复供应商模型自动加入答复生成池。" },
  },
  {
    key: "polishEffort",
    label: "润色强度",
    description: "控制润色目标的推理强度，默认跟随供应商和模型自身设置。",
    default: "provider",
    labels: { zh: "润色强度" },
    descriptions: { zh: "控制润色目标的推理强度，默认跟随供应商和模型自身设置。" },
  },
];

export default async () => ({
  async config(config) {
    config.provider ??= {};
    config.provider[PROVIDER] = {
      name: "Answer Polish",
      npm: "@ai-sdk/openai",
      api: `${DEFAULTS.gateway}/v1`,
      searches: true,
      models: Object.fromEntries(Object.entries(models).map(([id, m]) => [id, {
        name: m.name,
        reasoning: true,
        variants: Object.fromEntries(m.reasoningEfforts.map(effort => [
          effort, { reasoningEffort: effort },
        ])),
        tool_call: true,
        attachment: true,
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: m.context, output: 128000 },
        // The inner GPT and Gemini requests already account for their costs.
        cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      }])),
    };
  },
  auth: {
    provider: PROVIDER,
    single: true,
    maxConcurrency: 16,
    options: targetOptions,
    methods: [{
      type: "oauth",
      label: "使用本机 Magpie 已有账号",
      async authorize() {
        return {
          url: "",
          method: "auto",
          instructions: "复用本机 Magpie 中的 GPT 和 Gemini，无需另行登录。",
          async callback() { return { type: "success", key: "magpie-local" }; },
        };
      },
    }],
    async loader(_getAuth, provider) {
      return {
        apiKey: "magpie-local",
        baseURL: `${DEFAULTS.gateway}/v1`,
        fetch: createPolishFetch(provider.options),
      };
    },
  },
  async "chat.headers"(input, output) {
    if (input.model.providerID === PROVIDER && input.sessionID) {
      output.headers["x-polish-session"] = input.sessionID;
    }
  },
});
