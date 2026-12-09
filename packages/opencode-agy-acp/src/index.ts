import type { Credential, Plugin, Provider } from "@opencode/plugin";
import {
  createDefaultAccountStore,
  DEFAULT_ACCOUNT_ID,
  type AgyAccountStore,
  type ResolvedAgyAccount,
} from "./accounts/index.ts";
import { buildBillionContextLaunchConfig } from "./acp/billion-context.ts";
import { AgyAcpClient } from "./acp/client.ts";
import {
  AgySessionPool,
  type AgyLaunchContext,
  type AgyLaunchOverrides,
} from "./acp/pool.ts";
import { AgySessionBindingStore } from "./acp/session-map.ts";
import { SessionTracker } from "./acp/session-tracker.ts";
import {
  prepareShadowGeminiDir,
  removeShadowGeminiDir,
} from "./acp/shadow-gemini.ts";
import { rewriteForeignHostedTools } from "./aisdk/history-compat.ts";
import { AgyLanguageModel } from "./aisdk/language-model.ts";
import { registerAccountCommand } from "./command.ts";
import {
  ACCOUNT_HEADER,
  AGY_AISDK_PACKAGE,
  AGY_AISDK_PACKAGE_NAME,
  CHILD_SESSION_HEADER,
  DIRECTORY_HEADER,
  KIND_HEADER,
  PROVIDER_ID,
  PROVIDER_NAME,
  SESSION_HEADER,
  THOUGHT_LEVEL_HEADER,
} from "./constants.ts";
import { detectAgyCli } from "./detect.ts";
import { log, setDebugOverride } from "./log.ts";
import { SubagentMcpBridge, type BridgeHost } from "./mcp/index.ts";
import {
  buildAgyProviderModels,
  getAgyModels,
  setDiscoveredAgyModels,
} from "./models.ts";
import { AgyStepsStore } from "./steps/index.ts";

type ProviderInfo = Provider.Info;

const AUTH_METHOD_ID = "agy-cli";

function buildProviderInfo(): ProviderInfo {
  return {
    id: PROVIDER_ID,
    name: PROVIDER_NAME,
    activation: "enabled",
    package: AGY_AISDK_PACKAGE,
    settings: {
      provider: PROVIDER_ID,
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
  subagentBridge?: unknown;
  maxSubagentDepth?: unknown;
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
    const stepsStore = new AgyStepsStore({
      resolveStateDir: () => accountStore.stateDir,
    });
    try {
      stepsStore.prune();
    } catch {
      // ignore initial steps GC errors
    }
    const sessionTracker = new SessionTracker();
    const billionContextOpt =
      typeof opts.billionContext === "boolean" || typeof opts.billionContext === "string"
        ? opts.billionContext
        : undefined;
    const disableAgyHindsight =
      typeof opts.disableAgyHindsight === "boolean" ? opts.disableAgyHindsight : true;
    const subagentBridgeEnabled =
      typeof opts.subagentBridge === "boolean" ? opts.subagentBridge : true;
    const maxSubagentDepth =
      typeof opts.maxSubagentDepth === "number" ? opts.maxSubagentDepth : undefined;

    let subagentBridge: SubagentMcpBridge | undefined;
    if (subagentBridgeEnabled) {
      const bridgeHost: BridgeHost = {
        async listAgents(targetDirectory) {
          const dir = targetDirectory ?? directory;
          const res = await ctx.agent.list({ location: { directory: dir } });
          return res.data.map((a) => ({
            id: a.id,
            name: a.name,
            description: a.description,
            mode: a.mode,
            hidden: a.hidden,
            model: a.model,
          }));
        },
        async createSession(input) {
          const created = await ctx.session.create({
            title: input.title ?? null,
            agent: input.agent ?? null,
            model: input.model ?? null,
            location: input.directory ? { directory: input.directory } : null,
            metadata: (input.metadata as Record<string, never> | undefined) ?? null,
          });
          return { id: created.id };
        },
        async getSession(sessionID) {
          const info = await ctx.session.get({ sessionID });
          return { id: info.id, outcome: info.outcome };
        },
        async promptSession(sessionID, text) {
          await ctx.session.prompt({ sessionID, text });
        },
        async waitSession(sessionID) {
          await ctx.session.wait({ sessionID });
        },
        async interruptSession(sessionID) {
          await ctx.session.interrupt({ sessionID });
        },
        async readSessionMessages(sessionID) {
          return ctx.session.context({ sessionID });
        },
      };

      const bridge = new SubagentMcpBridge({
        host: bridgeHost,
        maxDepth: maxSubagentDepth,
        onChildSessionCreated: (childId, meta) => {
          sessionTracker.recordBridgeChild(
            childId,
            meta.parentSessionId,
            meta.depth,
            meta.directory,
          );
        },
      });
      try {
        await bridge.start();
        subagentBridge = bridge;
      } catch (err) {
        log.warn(
          "[opencode-agy-acp] failed to start subagent MCP bridge:",
          err instanceof Error ? err.message : err,
        );
      }
    }

    const prepareLaunch = (
      account?: ResolvedAgyAccount,
      launchCtx?: AgyLaunchContext,
    ): AgyLaunchOverrides => {
      const target = account ?? accountStore.getActiveAccount();
      const extraArgs: string[] = [];
      const extraEnv: Record<string, string> = {};
      let cleanup: (() => void) | undefined;

      if (subagentBridge && launchCtx && !launchCtx.isolated) {
        const depth = Math.max(
          sessionTracker.getDepth(launchCtx.sessionKey),
          subagentBridge.getSessionDepth(launchCtx.sessionKey),
        );
        const mcpServer = subagentBridge.buildMcpServerConfig({
          parentSessionId: launchCtx.sessionKey,
          cwd: launchCtx.cwd,
          depth,
        });
        if (mcpServer) {
          const scopeKey = `bridge:${launchCtx.sessionKey ?? "ephemeral"}:${launchCtx.cwd}:${depth}:${process.pid}`;
          const shadowGemini = prepareShadowGeminiDir(target.home, {
            enabled: disableAgyHindsight,
            mcpServers: { [subagentBridge.serverName]: mcpServer },
            scopeKey,
          });
          if (shadowGemini) {
            extraArgs.push("--gemini-dir", shadowGemini);
            cleanup = () => removeShadowGeminiDir(shadowGemini);
          }
        }
      }

      if (extraArgs.length === 0) {
        const shadowGemini = prepareShadowGeminiDir(target.home, {
          enabled: disableAgyHindsight,
        });
        if (shadowGemini) {
          extraArgs.push("--gemini-dir", shadowGemini);
        }
      }

      const bc = buildBillionContextLaunchConfig(target.env, { billionContext: billionContextOpt });
      if (bc.extraArgs) extraArgs.push(...bc.extraArgs);
      if (bc.extraEnv) Object.assign(extraEnv, bc.extraEnv);

      return {
        ...(extraArgs.length > 0 ? { extraArgs } : {}),
        ...(Object.keys(extraEnv).length > 0 ? { extraEnv } : {}),
        ...(cleanup ? { cleanup } : {}),
      };
    };

    const pool = new AgySessionPool({
      bindingStore,
      prepareLaunch,
    });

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
        launch.cleanup?.();
      }
    };

    await ctx.provider.transform((providers) => {
      providers.add({
        info: buildProviderInfo(),
        models: buildAgyProviderModels(getAgyModels()),
      });
    });

    await ctx.aisdk.hook(
      "sdk",
      (evt) => {
        if (evt.package !== AGY_AISDK_PACKAGE_NAME) return;
        evt.sdk = {
          languageModel: (modelID: string) =>
            new AgyLanguageModel(modelID, {
              pool,
              accountStore,
              defaultDirectory: directory,
              stepsStore,
            }),
        };
      },
      { providerID: PROVIDER_ID },
    );

    await ctx.session.hook(
      "model.request",
      async (request) => {
        const activeAccount = accountStore.getActiveAccount();
        if (request.sessionID && !sessionTracker.has(request.sessionID)) {
          const info = await ctx.session
            .get({ sessionID: request.sessionID })
            .catch(() => undefined);
          if (info) {
            sessionTracker.recordSessionInfo({
              id: info.id,
              parentID: info.parentID,
              directory: info.location?.directory,
              metadata: info.metadata as Record<string, unknown> | undefined,
            });
          }
        }
        const resolvedDir = sessionTracker.getDirectory(request.sessionID) ?? directory;
        request.headers[DIRECTORY_HEADER] = encodeURIComponent(resolvedDir);
        request.headers[KIND_HEADER] = request.kind;
        request.headers[ACCOUNT_HEADER] = activeAccount.id;
        if (request.sessionID) {
          request.headers[SESSION_HEADER] = request.sessionID;
          if (sessionTracker.isChildSession(request.sessionID)) {
            request.headers[CHILD_SESSION_HEADER] = "1";
          }
        }
        if (request.model.variant && request.model.variant !== "default") {
          request.headers[THOUGHT_LEVEL_HEADER] = request.model.variant;
        }
      },
      { providerID: PROVIDER_ID },
    );

    // 切换非 AGY 模型或运行辅助模型（title/compaction/generate）时，转写 AGY 托管工具记录避免协议下发报错
    for (const hookName of ["context", "compaction", "title", "generate"] as const) {
      await ctx.session.hook(hookName, (event) => {
        if (event.model.providerID === PROVIDER_ID) return;
        event.messages = rewriteForeignHostedTools(
          event.messages as unknown as Array<Record<string, unknown>>,
        ) as unknown as typeof event.messages;
      });
    }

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
            data?: {
              sessionID?: string;
              parentID?: string;
              location?: { directory?: string };
              metadata?: Record<string, unknown>;
              integrationID?: string;
              credentialID?: string | null;
            };
          };
          if (e.type === "session.created" && e.data?.sessionID) {
            sessionTracker.recordSessionInfo({
              id: e.data.sessionID,
              parentID: e.data.parentID,
              directory: e.data.location?.directory,
              metadata: e.data.metadata,
            });
            continue;
          }
          if (e.type === "session.moved" && e.data?.sessionID && e.data.location?.directory) {
            const nextDir = e.data.location.directory;
            sessionTracker.recordMoved(e.data.sessionID, nextDir);
            await pool.closeSession(e.data.sessionID, { keepCwd: nextDir });
            continue;
          }
          if (e.type === "session.deleted" && e.data?.sessionID) {
            sessionTracker.deleteSession(e.data.sessionID);
            try {
              stepsStore.deleteSession(e.data.sessionID);
            } catch {
              // ignore steps cleanup errors
            }
            await pool.closeSession(e.data.sessionID);
            continue;
          }
          if (
            (e.type === "session.execution.interrupted" ||
              e.type === "session.execution.failed") &&
            e.data?.sessionID
          ) {
            await pool.cancelSession(e.data.sessionID);
            await subagentBridge?.interruptChildren(e.data.sessionID);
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
      await subagentBridge?.close();
      await pool.closeAll();
    };
  },
};

export default AgyAcpPlugin;
