import type { Credential, Plugin, Provider } from "@opencode/plugin";
import {
  createDefaultAccountStore,
  DEFAULT_ACCOUNT_ID,
  type AgyAccountStore,
  type ResolvedAgyAccount,
} from "./accounts/index.ts";
import { buildBillionContextLaunchConfig } from "./acp/billion-context.ts";
import { AgyAcpClient } from "./acp/client.ts";
import type { AgyLaunchOverrides } from "./acp/pool.ts";
import { AgySessionBindingStore } from "./acp/session-map.ts";
import { prepareShadowGeminiDir } from "./acp/shadow-gemini.ts";
import { registerAccountCommand } from "./command.ts";
import {
  ACCOUNT_HEADER,
  DIRECTORY_HEADER,
  KIND_HEADER,
  OPENAI_COMPATIBLE_PACKAGE,
  PROVIDER_ID,
  PROVIDER_NAME,
  SESSION_HEADER,
  THOUGHT_LEVEL_HEADER,
} from "./constants.ts";
import { detectAgyCli } from "./detect.ts";
import { log, setDebugOverride } from "./log.ts";
import {
  buildAgyProviderModels,
  getAgyModels,
  setDiscoveredAgyModels,
} from "./models.ts";
import { AgyProxyServer } from "./proxy.ts";

type ProviderInfo = Provider.Info;

const AUTH_METHOD_ID = "agy-cli";

function buildProviderInfo(baseURL: string): ProviderInfo {
  return {
    id: PROVIDER_ID,
    name: PROVIDER_NAME,
    activation: "enabled",
    package: OPENAI_COMPATIBLE_PACKAGE,
    settings: {
      baseURL,
      provider: PROVIDER_ID,
      apiKey: "agy-acp-proxy",
    },
  } as unknown as ProviderInfo;
}

function readCredentialAccountId(credential: unknown): string | undefined {
  if (!credential || typeof credential !== "object") return undefined;
  const record = credential as {
    metadata?: { accountId?: unknown };
    access?: unknown;
  };
  if (typeof record.metadata?.accountId === "string" && record.metadata.accountId.trim()) {
    return record.metadata.accountId.trim();
  }
  if (
    typeof record.access === "string" &&
    record.access.trim() &&
    record.access !== "agy-cli"
  ) {
    return record.access.trim();
  }
  return undefined;
}

function resolveOrCreateAccountFromForm(
  store: AgyAccountStore,
  accountInput: string,
  homeInput?: string,
): ResolvedAgyAccount {
  const query = accountInput.trim() || DEFAULT_ACCOUNT_ID;
  try {
    return store.resolveAccount(query);
  } catch {
    const created = store.createAccount({
      label: query,
      ...(homeInput?.trim() ? { home: homeInput.trim() } : {}),
    });
    return store.resolveAccount(created.id);
  }
}

interface PluginOptionsInput {
  debug?: unknown;
  storageDir?: unknown;
  autoDetectExistingToolHomes?: unknown;
  env?: unknown;
  billionContext?: unknown;
  disableAgyHindsight?: unknown;
}

function sanitizeCustomEnvOption(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || typeof v !== "string") continue;
    const val = v.trim();
    if (!val) continue;
    out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export const AgyAcpPlugin: Plugin.Plugin = {
  id: "misakacloud.opencode-agy-acp",
  async setup(ctx) {
    const opts = (ctx.options as PluginOptionsInput | undefined) ?? {};
    setDebugOverride(typeof opts.debug === "boolean" ? opts.debug : undefined);
    const directory = ctx.location.directory;
    const accountStore = createDefaultAccountStore({
      storageDir: typeof opts.storageDir === "string" ? opts.storageDir : undefined,
      autoDetectExistingToolHomes:
        typeof opts.autoDetectExistingToolHomes === "boolean"
          ? opts.autoDetectExistingToolHomes
          : undefined,
      customEnv: sanitizeCustomEnvOption(opts.env),
    });
    const bindingStore = new AgySessionBindingStore(ctx.storage);
    const billionContextOpt =
      typeof opts.billionContext === "boolean" || typeof opts.billionContext === "string"
        ? opts.billionContext
        : undefined;
    const disableAgyHindsight =
      typeof opts.disableAgyHindsight === "boolean" ? opts.disableAgyHindsight : true;

    const prepareLaunch = (account?: ResolvedAgyAccount): AgyLaunchOverrides => {
      const target = account ?? accountStore.getActiveAccount();
      const extraArgs: string[] = [];
      const extraEnv: Record<string, string> = {};

      const shadowGemini = prepareShadowGeminiDir(target.home, { enabled: disableAgyHindsight });
      if (shadowGemini) {
        extraArgs.push("--gemini-dir", shadowGemini);
      }

      const bc = buildBillionContextLaunchConfig(target.env, { billionContext: billionContextOpt });
      if (bc.extraArgs) extraArgs.push(...bc.extraArgs);
      if (bc.extraEnv) Object.assign(extraEnv, bc.extraEnv);

      return {
        ...(extraArgs.length > 0 ? { extraArgs } : {}),
        ...(Object.keys(extraEnv).length > 0 ? { extraEnv } : {}),
      };
    };

    const proxy = new AgyProxyServer({
      accountStore,
      bindingStore,
      prepareLaunch,
    });
    let baseURL = "http://127.0.0.1:0/__acp/v1";

    try {
      baseURL = await proxy.start();
    } catch (err) {
      log.error(
        "[opencode-agy-acp] failed to start proxy",
        err instanceof Error ? err.message : err,
      );
    }

    const refreshCatalog = async (account: ResolvedAgyAccount): Promise<void> => {
      const check = await detectAgyCli();
      if (!check.installed || !check.versionOk) {
        log.warn("[opencode-agy-acp]", check.diagnostic);
        return;
      }
      const launch = prepareLaunch(account);
      const probe = new AgyAcpClient(directory, {
        account,
        extraArgs: launch.extraArgs,
        extraEnv: launch.extraEnv,
      });
      try {
        const catalog = await probe.discoverCatalog();
        if (setDiscoveredAgyModels(catalog.models)) {
          await ctx.provider.reload();
        }
      } catch (err) {
        log.debug(
          "[opencode-agy-acp] catalog discovery skipped/failed:",
          err instanceof Error ? err.message : err,
        );
      } finally {
        await probe.close();
      }
    };

    await ctx.provider.transform((providers) => {
      providers.add({
        info: buildProviderInfo(baseURL),
        models: buildAgyProviderModels(getAgyModels()),
      });
    });

    await ctx.session.hook(
      "model.request",
      async (request) => {
        const liveUrl = await proxy.start();
        const activeAccount = accountStore.getActiveAccount();
        request.baseURL = liveUrl;
        request.headers[DIRECTORY_HEADER] = encodeURIComponent(directory);
        request.headers[KIND_HEADER] = request.kind;
        request.headers[ACCOUNT_HEADER] = activeAccount.id;
        if (request.sessionID) {
          request.headers[SESSION_HEADER] = request.sessionID;
        }
        if (request.model.variant && request.model.variant !== "default") {
          request.headers[THOUGHT_LEVEL_HEADER] = request.model.variant;
        }
      },
      { providerID: PROVIDER_ID },
    );

    await ctx.integration.transform((integrations) => {
      integrations.method.update({
        integrationID: PROVIDER_ID,
        method: {
          id: AUTH_METHOD_ID,
          label: "Antigravity CLI (Local / Isolated Account)",
          type: "oauth",
          form: [
            {
              key: "account",
              type: "string",
              title: "账号标识或名称（Account ID / Label）",
              description:
                "填 default 使用系统默认 agy 登录态；填入自定义名称（如 work、personal）将读取或新建对应的隔离 HOME 账号。",
              placeholder: "default",
              default: "default",
              required: true,
            },
            {
              key: "home",
              type: "string",
              title: "自定义隔离 HOME 目录（可选）",
              description:
                "留空将自动放在 ~/.local/state/opencode-agy-acp/accounts/<id>；仅在新建自定义路径账号时生效。",
              placeholder: "/path/to/isolated-home",
            },
          ],
        },
        label: (credential) => {
          const meta = credential.metadata as { label?: unknown; accountId?: unknown } | undefined;
          if (typeof meta?.label === "string" && meta.label.trim()) return meta.label.trim();
          if (typeof meta?.accountId === "string" && meta.accountId.trim()) return meta.accountId;
          return credential.access === "agy-cli" ? "System Default" : credential.access;
        },
        async authorize(answer) {
          const check = await detectAgyCli();
          if (!check.installed || !check.versionOk) {
            throw new Error(check.diagnostic);
          }
          const accountInput = typeof answer.account === "string" ? answer.account : "";
          const homeInput = typeof answer.home === "string" ? answer.home : undefined;
          const resolved = resolveOrCreateAccountFromForm(accountStore, accountInput, homeInput);
          accountStore.setActiveAccount(resolved.id);

          return {
            url: "https://antigravity.google/docs/getting-started?tab=cli",
            mode: "auto",
            instructions: [
              `已绑定并切换到账号 "${resolved.label}" (${resolved.id})。`,
              `隔离 HOME: ${resolved.home}`,
              "若该账号尚未登录，请直接在终端手动执行以下命令（插件不会自动弹框）：",
              resolved.loginCommand,
            ].join("\n"),
            callback: Promise.resolve({
              type: "oauth" as const,
              methodID: AUTH_METHOD_ID as Credential.OAuth["methodID"],
              refresh: resolved.id,
              access: resolved.id,
              expires: 0,
              metadata: {
                accountId: resolved.id,
                label: resolved.label,
                home: resolved.home,
              },
            }),
          };
        },
      });
      integrations.update(PROVIDER_ID, (integration) => {
        integration.name = PROVIDER_NAME;
      });
    });

    await registerAccountCommand(ctx, {
      store: accountStore,
      onAccountChanged: async () => {
        void refreshCatalog(accountStore.getActiveAccount());
      },
    });

    // 后台使用当前激活账号探测真实模型目录（不阻塞插件加载，未登录时不刷屏报错）
    void refreshCatalog(accountStore.getActiveAccount());

    const abortController = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: abortController.signal })) {
          const e = event as {
            type?: string;
            data?: { sessionID?: string; integrationID?: string; credentialID?: string | null };
          };
          if (
            (e.type === "session.execution.interrupted" ||
              e.type === "session.execution.failed") &&
            e.data?.sessionID
          ) {
            await proxy.pool.cancelSession(e.data.sessionID);
            continue;
          }
          if (e.type === "credential.switched" && e.data?.integrationID === PROVIDER_ID) {
            const conn = await ctx.integration.connection.active(PROVIDER_ID).catch(() => undefined);
            if (!conn) continue;
            const cred = await ctx.integration.connection.resolve(conn).catch(() => undefined);
            const accountId = readCredentialAccountId(cred);
            if (!accountId) continue;
            try {
              accountStore.setActiveAccount(accountId);
              log.debug("[opencode-agy-acp] synced active account from OpenCode credential:", accountId);
              void refreshCatalog(accountStore.getActiveAccount());
            } catch (err) {
              log.debug("[opencode-agy-acp] credential account sync skipped:", err);
            }
          }
        }
      } catch (err) {
        if (!abortController.signal.aborted) {
          log.debug("[opencode-agy-acp] event subscription ended", err);
        }
      }
    })();

    return async () => {
      abortController.abort();
      setDebugOverride(undefined);
      await proxy.stop();
    };
  },
};

export default AgyAcpPlugin;
