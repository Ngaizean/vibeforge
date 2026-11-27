import { createPolishFetch, normalizeGateway, PROVIDER, DEFAULTS } from "./transport.mjs";

const models = {
  "answer-polish": {
    name: "Answer Polish",
    context: 872000,
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
  },
};

// Magpie passes plugins.json options as the factory's second argument.
// auth.loader's provider.options contains provider metadata, not these settings.
export default async (_input, pluginOptions = {}) => ({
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
      const settings = { ...provider?.options, ...pluginOptions };
      return {
        apiKey: "magpie-local",
        baseURL: `${normalizeGateway(settings.gateway ?? DEFAULTS.gateway)}/v1`,
        fetch: createPolishFetch(settings),
      };
    },
  },
  async "chat.headers"(input, output) {
    if (input.model.providerID === PROVIDER && input.sessionID) {
      output.headers["x-polish-session"] = input.sessionID;
    }
  },
});
