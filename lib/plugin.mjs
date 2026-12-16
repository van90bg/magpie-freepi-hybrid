import { accountFromToken, beginBrowserLogin, loadUsage, resetUsageCache } from "./login.mjs";
import {
  ICON,
  MAX_CONCURRENCY,
  PROVIDER,
  SDK,
  configModels,
  defaultProviderModel,
  fallbackEntries,
  loadCatalog,
  mergeModel,
  originOf,
  providerModels,
  resetCatalogCache,
  resolveToken,
  toProviderOverride,
} from "./protocol.mjs";
import { createRelay, resetSessions } from "./relay.mjs";

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function isFullProviderModel(model) {
  return isPlainObject(model) && isPlainObject(model.api) && isPlainObject(model.limit);
}

function snapshotModels(models) {
  const copy = {};
  if (!isPlainObject(models)) return copy;
  for (const [id, model] of Object.entries(models)) {
    if (isPlainObject(model)) copy[id] = mergeModel({}, model);
  }
  return copy;
}

function withImpressions(usage, count) {
  if (!count) return usage;
  return {
    ...usage,
    windows: [
      ...(Array.isArray(usage?.windows) ? usage.windows : []),
      { name: "曝光", display: `${count} banner`, aside: true },
    ],
  };
}

export function createFreepiPlugin({
  fetch: baseFetch = globalThis.fetch.bind(globalThis),
  env = process.env,
} = {}) {
  return async function freepiPlugin(input, hostOptions) {
    // magpie hands provider options through input.magpie.options; a direct call may
    // pass them as the second argument. `direct` drops magpie's proxy chain.
    const options = { ...(input?.magpie?.options ?? {}), ...(hostOptions ?? {}) };
    const doFetch = options.direct === true
      ? (url, init) => baseFetch(url, { ...init, proxy: false })
      : baseFetch;
    const origin = originOf(options, env);
    const api = `${origin}/v1`;
    const relay = createRelay({
      fetch: doFetch,
      baseUrl: origin,
      stripBanner: options.stripBanner !== false,
    });
    let userConfigModels = null;
    let lastMutatedModels = null;
    const injectedCatalogIds = new Set();

    const tokenOf = (auth) => resolveToken(auth);

    return {
      config: async (cfg) => {
        cfg.provider ??= {};
        const catalog = await loadCatalog(doFetch, origin);
        const entries = catalog.entries.length > 0 ? catalog.entries : fallbackEntries();
        const existing = isPlainObject(cfg.provider[PROVIDER]) ? cfg.provider[PROVIDER] : {};
        const existingModels = isPlainObject(existing.models) ? existing.models : {};
        if (userConfigModels === null || existing.models !== lastMutatedModels) {
          userConfigModels = snapshotModels(existingModels);
        }
        const baseModels = configModels(entries);
        for (const id of Object.keys(baseModels)) {
          injectedCatalogIds.add(id);
        }
        const mergedModels = { ...baseModels };
        for (const [id, override] of Object.entries(userConfigModels)) {
          mergedModels[id] = baseModels[id]
            ? mergeModel(baseModels[id], override)
            : mergeModel({}, override);
        }
        lastMutatedModels = mergedModels;
        cfg.provider[PROVIDER] = {
          name: "FreePI",
          npm: SDK,
          api,
          ...existing,
          models: mergedModels,
        };
      },
      auth: {
        provider: PROVIDER,
        icon: ICON,
        maxConcurrency: MAX_CONCURRENCY,
        methods: [
          {
            type: "oauth",
            label: "浏览器登录",
            async authorize() {
              try {
                const clientVersion = await relay.version(false);
                return await beginBrowserLogin(doFetch, origin, {
                  clientVersion,
                  refreshVersion: () => relay.version(true),
                });
              } catch {
                return { type: "failed", error: "连不上 FreePI，浏览器登录没有开始" };
              }
            },
          },
          {
            type: "oauth",
            label: "粘贴 Bearer token",
            get prompts() {
              return [{
                type: "text",
                key: "token",
                message: "粘贴 FreePI 的 Bearer token",
                placeholder: "eyJhbGciOiJIUzI1NiJ9...",
                validate: (value) => (String(value ?? "").trim().replace(/^Bearer\s+/iu, "").length >= 20
                  ? undefined
                  : "token 太短"),
              }];
            },
            async authorize(inputs) {
              const token = String(inputs?.token ?? "").trim().replace(/^Bearer\s+/iu, "");
              if (!token) throw new Error("token 为空");
              return {
                url: "",
                opened: true,
                method: "auto",
                instructions: "正在向 FreePI 验证 token…",
                async callback() {
                  const account = await accountFromToken(doFetch, origin, token);
                  if (account.type !== "success") return account;
                  return { ...account, metadata: { ...account.metadata, source: "token" } };
                },
              };
            },
          },
        ],
        async loader(getAuth) {
          return {
            baseURL: api,
            apiKey: "",
            async fetch(input, init) {
              const auth = await getAuth();
              return relay.fetch(input, { ...init, token: tokenOf(auth) });
            },
          };
        },
        async usage(getAuth) {
          const auth = await getAuth();
          const token = tokenOf(auth);
          const usage = token
            ? await loadUsage(doFetch, origin, token)
            : { signIn: "expired", error: "FreePI 未登录", windows: [] };
          return withImpressions(usage, relay.stats.impressions);
        },
      },
      provider: {
        id: PROVIDER,
        async models(provider) {
          const catalog = await loadCatalog(doFetch, origin);
          const existing = isPlainObject(provider?.models) ? provider.models : {};
          const entries = catalog.entries.length > 0 ? catalog.entries : fallbackEntries();
          const base = providerModels(entries, api);
          const merged = { ...base };
          const handled = new Set();

          if (userConfigModels) {
            for (const [id, override] of Object.entries(userConfigModels)) {
              handled.add(id);
              const providerOverride = toProviderOverride(override);
              if (merged[id]) {
                merged[id] = mergeModel(merged[id], providerOverride);
              } else {
                const fromProvider = isPlainObject(existing[id]) ? toProviderOverride(existing[id]) : undefined;
                merged[id] = mergeModel(
                  mergeModel(defaultProviderModel(id, api), fromProvider),
                  providerOverride,
                );
              }
            }
          }

          for (const [id, model] of Object.entries(existing)) {
            if (!isPlainObject(model) || handled.has(id)) continue;
            if (catalog.live && injectedCatalogIds.has(id)) continue;
            if (!catalog.live && isFullProviderModel(model) && !injectedCatalogIds.has(id)) {
              merged[id] = mergeModel({}, model);
              continue;
            }
            const providerOverride = toProviderOverride(model);
            if (merged[id]) {
              if (!injectedCatalogIds.has(id)) {
                merged[id] = mergeModel(merged[id], providerOverride);
              }
            } else {
              merged[id] = mergeModel(defaultProviderModel(id, api), providerOverride);
            }
          }

          return merged;
        },
      },
    };
  };
}

export function resetPluginState() {
  resetCatalogCache();
  resetSessions();
  resetUsageCache();
}
