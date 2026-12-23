import path from "node:path";
import type { Credential, Plugin, Provider } from "@opencode/plugin";
import {
  AgyCredentialSync,
  AgyOidcSessionManager,
  createDefaultAccountStore,
  DEFAULT_ACCOUNT_ID,
  formatAgyCredentialLabel,
  maybeRefreshActiveAccountQuota,
  readAgyCredentialAccountId,
  watchAgyAccountStoreFile,
  type AgyAccountStore,
  type AgyCredentialActivateLike,
  type AgyIntegrationSyncClientLike,
  type ResolvedAgyAccount,
} from "./accounts/index.ts";
import { buildBillionContextLaunchConfig } from "./acp/billion-context.ts";
import { AgyCatalogCache } from "./acp/catalog-cache.ts";
import { AgyAcpClient } from "./acp/client.ts";
import { agyQuotaMemo } from "./acp/notices.ts";
import {
  AgySessionPool,
  type AgyLaunchContext,
  type AgyLaunchOverrides,
} from "./acp/pool.ts";
import { AgySessionBindingStore } from "./acp/session-map.ts";
import { QuestionToolBridge } from "./acp/question-bridge.ts";
import { SessionTracker } from "./acp/session-tracker.ts";
import {
  dispatchSteer,
  failPendingSteers,
  maskDeliveredSteers,
  STEER_METADATA,
  type SteerDelivery,
} from "./acp/steer.ts";
import { ensureQueuedMessagesSendImmediately } from "./acp/queued-messages.ts";
import {
  prepareShadowGeminiDir,
  removeShadowGeminiDir,
  sweepStaleShadowGeminiDirs,
} from "./acp/shadow-gemini.ts";
import { packAgyPromptFrame } from "./aisdk/frame-budget.ts";
import { rewriteForeignHostedTools } from "./aisdk/history-compat.ts";
import { AgyLanguageModel } from "./aisdk/language-model.ts";
import {
  filterNoisyInstructionMessages,
  filterOpenCodeSystemParts,
} from "./aisdk/oc-system-prompt.ts";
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
const EVENT_RECONNECT_BASE_MS = 500;
const EVENT_RECONNECT_MAX_MS = 30_000;

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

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
  syncUsageOnActiveSession?: unknown;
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
      syncUsageOnActiveSession:
        typeof opts.syncUsageOnActiveSession === "boolean"
          ? opts.syncUsageOnActiveSession
          : undefined,
      customEnv: sanitizeCustomEnvOption(opts.env),
    });
    const bindingStore = new AgySessionBindingStore(ctx.storage);
    const catalogCache = new AgyCatalogCache({
      resolveStateDir: () => accountStore.stateDir,
    });
    const shadowRoot = path.join(accountStore.stateDir, "shadow-homes");
    const attachmentsOffloadDir = path.join(accountStore.stateDir, "attachments-offload");
    try {
      sweepStaleShadowGeminiDirs(shadowRoot);
    } catch {
      // ignore initial shadow home GC errors
    }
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

    let launchSeq = 0;
    const ensuredQueuedHomes = new Set<string>();
    const prepareLaunch = (
      account?: ResolvedAgyAccount,
      launchCtx?: AgyLaunchContext,
    ): AgyLaunchOverrides => {
      const target = account ?? accountStore.getActiveAccount();
      // 在构建影子软链树之前预先确保源账号 antigravity-cli/settings.json 已就绪，使新建隔离账号也能软链并启用实时 steer
      if (!ensuredQueuedHomes.has(target.home)) {
        ensuredQueuedHomes.add(target.home);
        ensureQueuedMessagesSendImmediately(target.home, {
          createIfMissing: !target.isDefault,
        });
      }
      const extraArgs: string[] = [];
      const extraEnv: Record<string, string> = {};
      const launchId = ++launchSeq;
      let shadowGemini: string | undefined;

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
          const scopeKey = `bridge:${launchCtx.sessionKey ?? "ephemeral"}:${launchCtx.cwd}:${depth}:${process.pid}:${launchId}`;
          shadowGemini = prepareShadowGeminiDir(target.home, {
            enabled: disableAgyHindsight,
            shadowRoot,
            mcpServers: { [subagentBridge.serverName]: mcpServer },
            scopeKey,
          });
        }
      }

      if (!shadowGemini) {
        const scopeKey = `plain:${launchCtx?.sessionKey ?? "probe"}:${launchCtx?.cwd ?? directory}:${process.pid}:${launchId}`;
        shadowGemini = prepareShadowGeminiDir(target.home, {
          enabled: disableAgyHindsight,
          shadowRoot,
          scopeKey,
        });
      }

      if (shadowGemini) {
        extraArgs.push("--gemini-dir", shadowGemini);
      }
      const cleanup = shadowGemini ? () => removeShadowGeminiDir(shadowGemini) : undefined;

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
    const questionBridge = new QuestionToolBridge();
    const steerDeliveries = new Map<string, SteerDelivery>();

    const abortController = new AbortController();
    let catalogRefreshGen = 0;
    let catalogRefreshChain: Promise<void> = Promise.resolve();
    let activeCatalogProbe: { client: AgyAcpClient; cleanup?: () => void } | null = null;
    const closeCatalogProbe = async (
      probeEntry: { client: AgyAcpClient; cleanup?: () => void } | null,
    ): Promise<void> => {
      if (!probeEntry) return;
      if (activeCatalogProbe === probeEntry) activeCatalogProbe = null;
      await probeEntry.client.close().catch(() => {});
      try {
        probeEntry.cleanup?.();
      } catch {
        // ignore probe cleanup errors
      }
    };
    const initialCachedModels = catalogCache.load(accountStore.getActiveAccount().id);
    if (initialCachedModels) {
      setDiscoveredAgyModels(initialCachedModels);
    }

    const refreshCatalog = (account: ResolvedAgyAccount): Promise<void> => {
      const gen = ++catalogRefreshGen;
      const run = async () => {
        if (abortController.signal.aborted || gen !== catalogRefreshGen) return;
        const cachedForAccount = catalogCache.load(account.id);
        if (cachedForAccount && setDiscoveredAgyModels(cachedForAccount)) {
          await ctx.provider.reload().catch(() => {});
        }
        const check = await detectAgyCli();
        if (abortController.signal.aborted || gen !== catalogRefreshGen) return;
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
        const probeEntry = { client: probe, cleanup: launch.cleanup };
        activeCatalogProbe = probeEntry;
        try {
          if (abortController.signal.aborted || gen !== catalogRefreshGen) return;
          const catalog = await probe.discoverCatalog();
          if (abortController.signal.aborted || gen !== catalogRefreshGen) return;
          if (probe.tier) {
            try {
              accountStore.recordQuotaTier(account.id, probe.tier);
            } catch {
              // ignore tier cache errors
            }
          }
          if (catalog.models.length > 0) {
            catalogCache.save(account.id, catalog.models);
          }
          if (setDiscoveredAgyModels(catalog.models)) {
            await ctx.provider.reload();
          }
        } catch (err) {
          log.debug(
            "[opencode-agy-acp] catalog discovery skipped/failed:",
            err instanceof Error ? err.message : err,
          );
        } finally {
          await closeCatalogProbe(probeEntry);
        }
      };
      const next = catalogRefreshChain.then(run, run);
      catalogRefreshChain = next.catch(() => {});
      return next;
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
              bindingStore,
              sessionTracker,
              stepsStore,
              questionBridge,
              onActiveTurnCompleted: ({ account, tier, isolated }) => {
                if (tier) {
                  try {
                    accountStore.recordQuotaTier(account.id, tier);
                  } catch {
                    // ignore tier cache errors
                  }
                }
                if (!isolated && accountStore.getConfig().syncUsageOnActiveSession) {
                  void maybeRefreshActiveAccountQuota(accountStore, account.id);
                }
              },
              onTurnSettled: (sessionId) => {
                failPendingSteers(steerDeliveries, sessionId);
              },
            }),
        };
      },
      { providerID: PROVIDER_ID },
    );

    await ctx.session.hook(
      "model.request",
      async (request) => {
        const activeAccount = accountStore.getActiveAccount();
        if (request.sessionID && sessionTracker.needsHydration(request.sessionID)) {
          const info = await ctx.session
            .get({ sessionID: request.sessionID })
            .catch(() => undefined);
          if (info) {
            sessionTracker.recordSessionInfo({
              id: info.id,
              parentID: info.parentID,
              fork: (info as { fork?: { sessionID?: string; boundary?: unknown } | null }).fork,
              forkSessionID: (info as { forkSessionID?: string }).forkSessionID,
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

    // 运行中再次输入时，直接通过 ACP 向 agy 发送 steer prompt，避免排队到下一轮
    await ctx.session.hook("prompt", async (event) => {
      if (event.delivery !== "steer" || !event.sessionID) return;
      const text = event.prompt.text ?? "";
      // File resolution belongs to core. Leave attachments queued rather than
      // sending only their accompanying text and losing the file content.
      if (event.prompt.files?.length) return;
      if (!text) return;
      const session = await ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined);
      if (session?.model?.providerID !== PROVIDER_ID) return;
      const id = `${event.sessionID}:${event.messageID}`;
      if (steerDeliveries.has(id)) return;
      const resolvedDir = sessionTracker.getDirectory(event.sessionID) ?? directory;
      const account = accountStore.getActiveAccount();
      log.debug("[opencode-agy-acp] steering running turn", {
        sessionID: event.sessionID,
        length: text.length,
      });
      dispatchSteer(id, steerDeliveries,
        () => { event.metadata = { ...event.metadata, [STEER_METADATA]: id }; },
        () => {
          const steerBlocks = packAgyPromptFrame({
            userBlocks: [{ type: "text", text }],
            offloadDir: attachmentsOffloadDir,
          });
          const result = pool.steerInSession(event.sessionID, resolvedDir, account,
            (client) => client.steerPrompt(steerBlocks));
          return result.handled ? result.result : undefined;
        },
        (error) => log.warn("[opencode-agy-acp] steer failed; input remains queued", error),
      );
    });
    await ctx.session.hook("context", (event) => {
      if (event.model.providerID !== PROVIDER_ID) return;
      event.messages = maskDeliveredSteers(event.messages, steerDeliveries);
      const hasExecuteTool = "execute" in event.tools;
      event.messages = filterNoisyInstructionMessages(event.messages, hasExecuteTool);
      const resolvedDir = sessionTracker.getDirectory(event.sessionID) ?? directory;
      const activeAccount = accountStore.getActiveAccount();
      event.system = filterOpenCodeSystemParts(event.system, {
        kind: "primary",
        cwd: resolvedDir,
        accountHome: activeAccount.home,
        hasExecuteTool,
      });
    });

    // 切换非 AGY 模型时转写托管工具记录；AGY 辅助请求（title/compaction/generate）仅做 RFC2119 风控安全改写并完整保留任务指令
    for (const hookName of ["context", "compaction", "title", "generate"] as const) {
      await ctx.session.hook(hookName, (event) => {
        if (event.model.providerID === PROVIDER_ID) {
          if (hookName !== "context") {
            event.system = filterOpenCodeSystemParts(event.system, { kind: hookName });
          }
          return;
        }
        event.messages = rewriteForeignHostedTools(
          event.messages as unknown as Array<Record<string, unknown>>,
        ) as unknown as typeof event.messages;
      });
    }

    let knownAccountIds = new Set(accountStore.listAccounts().map((a) => a.id));
    const closeRemovedAccountPools = async () => {
      const currentIds = new Set(accountStore.listAccounts().map((a) => a.id));
      const removed = [...knownAccountIds].filter((id) => !currentIds.has(id));
      knownAccountIds = currentIds;
      await Promise.all(removed.map((id) => pool.closeAccount(id)));
    };

    const credentialSync = new AgyCredentialSync({
      store: accountStore,
      integration: ctx.integration as unknown as AgyIntegrationSyncClientLike,
      credential: ctx.credential as unknown as AgyCredentialActivateLike,
      integrationId: PROVIDER_ID,
      authMethodId: AUTH_METHOD_ID,
      directory,
      onActiveAccountChanged: (account) => {
        void refreshCatalog(account);
      },
      onAccountsRemoved: async (ids) => {
        for (const id of ids) knownAccountIds.delete(id);
        await Promise.all(ids.map((id) => pool.closeAccount(id)));
      },
      logger: log,
    });
    const oidcManager = new AgyOidcSessionManager();

    await ctx.integration.transform((integrations) => {
      integrations.method.update({
        integrationID: PROVIDER_ID,
        method: {
          id: AUTH_METHOD_ID,
          label: "Antigravity CLI (Google OIDC)",
          type: "oauth",
          form: [
            {
              key: "account",
              type: "string",
              title: "账号标识",
              description: "default 为系统默认，自定义名称将使用隔离 HOME。",
              placeholder: "default",
              default: "default",
              required: true,
            },
            {
              key: "home",
              type: "string",
              title: "隔离 HOME（可选）",
              description: "留空默认放在 accounts/<id>，仅新建时生效。",
              placeholder: "/path/to/isolated-home",
            },
            {
              key: "loginMode",
              type: "string",
              title: "授权方式",
              default: "auto",
              options: [
                {
                  value: "auto",
                  label: "自动（未登录时 OIDC）",
                  description: "已登录直接绑定，否则发起 OIDC",
                },
                {
                  value: "oidc",
                  label: "浏览器 OIDC 登录",
                  description: "强制重新授权",
                },
                {
                  value: "bind",
                  label: "仅绑定本地凭证",
                  description: "跳过浏览器，仅生成登录命令",
                },
              ],
            },
          ],
        },
        label: (credential) => {
          const meta = credential.metadata as
            | { label?: unknown; accountId?: unknown; email?: unknown }
            | undefined;
          if (typeof meta?.label === "string" && meta.label.trim()) {
            return formatAgyCredentialLabel({
              label: meta.label,
              email: typeof meta.email === "string" ? meta.email : undefined,
            });
          }
          if (typeof meta?.accountId === "string" && meta.accountId.trim()) return meta.accountId;
          return credential.access === "agy-cli" ? "System Default" : credential.access;
        },
        async authorize(answer) {
          const accountInput = typeof answer.account === "string" ? answer.account : "";
          const homeInput = typeof answer.home === "string" ? answer.home : undefined;
          const loginMode = typeof answer.loginMode === "string" ? answer.loginMode : "auto";
          const isSync = credentialSync.isSyncCreating(accountInput.trim() || DEFAULT_ACCOUNT_ID);
          if (!isSync) {
            const check = await detectAgyCli();
            if (!check.installed || !check.versionOk) {
              throw new Error(check.diagnostic);
            }
          }
          const resolved = resolveOrCreateAccountFromForm(accountStore, accountInput, homeInput);
          const accountView = accountStore
            .listAccounts()
            .find((item) => item.id === resolved.id);
          const alreadySignedIn =
            accountView?.status === "signed_in" || accountView?.status === "system_keyring";
          const shouldRunOidc =
            !isSync && (loginMode === "oidc" || (loginMode !== "bind" && !alreadySignedIn));

          if (!shouldRunOidc) {
            if (!isSync) {
              accountStore.setActiveAccount(resolved.id);
            }
            return {
              url: "https://antigravity.google/docs/getting-started?tab=cli",
              mode: "auto",
              instructions: [
                `已绑定账号 "${resolved.label}" (${resolved.id})。`,
                `隔离 HOME: ${resolved.home}`,
                "若后续需要重新登录，可在终端执行：",
                resolved.loginCommand,
              ].join("\n"),
              callback: Promise.resolve({
                type: "oauth" as const,
                methodID: AUTH_METHOD_ID as Credential.OAuth["methodID"],
                refresh: resolved.id,
                access: resolved.id,
                expires: accountView?.expiresAt ?? 0,
                metadata: {
                  accountId: resolved.id,
                  label: resolved.label,
                  home: resolved.home,
                  ...(accountView?.email ? { email: accountView.email } : {}),
                },
              }),
            };
          }

          const oidc = await oidcManager.start(accountStore, resolved.id);
          return {
            url: oidc.authUrl,
            mode: "code" as const,
            instructions: [
              `正在为账号 "${resolved.label}" (${resolved.id}) 进行 Google OIDC 登录。`,
              "请在浏览器中打开上方链接完成授权，然后将最终跳转页面的完整 URL（或 authorization code）粘贴到下方：",
            ].join("\n"),
            callback: async (codeOrUrl: string) => {
              const { account } = await oidcManager.complete(
                accountStore,
                resolved.id,
                oidc.sessionId,
                codeOrUrl,
              );
              accountStore.setActiveAccount(resolved.id);
              agyQuotaMemo.clearAccount(resolved.id);
              void refreshCatalog(accountStore.getActiveAccount());
              return {
                type: "oauth" as const,
                methodID: AUTH_METHOD_ID as Credential.OAuth["methodID"],
                refresh: resolved.id,
                access: resolved.id,
                expires: account.expiresAt ?? 0,
                metadata: {
                  accountId: resolved.id,
                  label: resolved.label,
                  home: resolved.home,
                  ...(account.email ? { email: account.email } : {}),
                },
              };
            },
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
      onAccountsMutated: async () => {
        await closeRemovedAccountPools();
        await credentialSync.syncFromStore({ forceRecreateDefault: true });
      },
    });

    // 后台同步 accounts.json 到 OpenCode 原生凭证，并使用当前激活账号探测真实模型目录
    void credentialSync.syncFromStore({ forceRecreateDefault: true });
    const stopAccountWatch = watchAgyAccountStoreFile(accountStore.stateFilePath, () => {
      void closeRemovedAccountPools();
      void credentialSync.syncFromStore();
    });
    void refreshCatalog(accountStore.getActiveAccount());

    type PluginBusEvent = {
      type?: string;
      data?: {
        sessionID?: string;
        parentID?: string;
        forkSessionID?: string;
        boundary?: unknown;
        location?: { directory?: string };
        metadata?: Record<string, unknown>;
        integrationID?: string;
        credentialID?: string | null;
      };
    };

    const handlePluginEvent = async (e: PluginBusEvent): Promise<void> => {
      if (e.type === "session.created" && e.data?.sessionID) {
        sessionTracker.recordSessionInfo({
          id: e.data.sessionID,
          parentID: e.data.parentID,
          forkSessionID: e.data.forkSessionID,
          directory: e.data.location?.directory,
          metadata: e.data.metadata,
        });
        return;
      }
      if (e.type === "session.forked" && e.data?.sessionID && e.data.parentID) {
        sessionTracker.recordForked({
          sessionID: e.data.sessionID,
          parentID: e.data.parentID,
          boundary: e.data.boundary,
          directory: e.data.location?.directory,
        });
        return;
      }
      if (e.type === "session.moved" && e.data?.sessionID && e.data.location?.directory) {
        const nextDir = e.data.location.directory;
        sessionTracker.recordMoved(e.data.sessionID, nextDir);
        await pool.closeSession(e.data.sessionID, { keepCwd: nextDir });
        return;
      }
      if (e.type === "session.deleted" && e.data?.sessionID) {
        const sid = e.data.sessionID;
        for (const id of steerDeliveries.keys()) {
          if (id.startsWith(`${sid}:`)) steerDeliveries.delete(id);
        }
        questionBridge.cancelSession(sid);
        sessionTracker.deleteSession(sid);
        subagentBridge?.deleteSession(sid);
        try {
          stepsStore.deleteSession(sid);
        } catch {
          // ignore steps cleanup errors
        }
        await bindingStore.removeSession(sid);
        await pool.closeSession(sid);
        return;
      }
      if (
        (e.type === "session.execution.interrupted" ||
          e.type === "session.execution.failed") &&
        e.data?.sessionID
      ) {
        const sid = e.data.sessionID;
        questionBridge.cancelSession(sid);
        failPendingSteers(steerDeliveries, sid);
        void pool
          .cancelSession(sid)
          .catch((err) => log.debug("[opencode-agy-acp] cancelSession failed", err));
        void subagentBridge
          ?.interruptChildren(sid)
          .catch((err) => log.debug("[opencode-agy-acp] interruptChildren failed", err));
        return;
      }
      if (e.type === "permission.asked") return void questionBridge.onPermissionAsked(e.data);
      if (e.type === "permission.replied") return void questionBridge.onPermissionReplied(e.data);
      if (e.type === "session.tool.success") return void questionBridge.onToolSuccess(e.data);
      if (e.type === "form.created") return void questionBridge.onFormCreated(e.data);
      if (e.type === "form.cancelled") return void questionBridge.onFormCancelled(e.data);
      if (e.type === "session.tool.failed") return void questionBridge.onToolFailed(e.data);
      if (e.type === "credential.updated") {
        void credentialSync
          .handleCredentialUpdated()
          .catch((err) => log.debug("[opencode-agy-acp] handleCredentialUpdated failed", err));
        return;
      }
      if (e.type === "credential.switched" && e.data?.integrationID === PROVIDER_ID) {
        const credentialID = e.data.credentialID;
        void (async () => {
          const conn = await ctx.integration.connection.active(PROVIDER_ID).catch(() => undefined);
          const cred = conn
            ? await ctx.integration.connection.resolve(conn).catch(() => undefined)
            : undefined;
          const fallbackAccountId = readAgyCredentialAccountId(cred);
          await credentialSync.handleCredentialSwitched(credentialID, fallbackAccountId);
        })().catch((err) => log.debug("[opencode-agy-acp] handleCredentialSwitched failed", err));
      }
    };

    void (async () => {
      let backoffMs = EVENT_RECONNECT_BASE_MS;
      while (!abortController.signal.aborted) {
        let receivedAny = false;
        try {
          for await (const event of ctx.event.subscribe({ signal: abortController.signal })) {
            receivedAny = true;
            backoffMs = EVENT_RECONNECT_BASE_MS;
            await handlePluginEvent(event as PluginBusEvent);
          }
        } catch (err) {
          if (!abortController.signal.aborted) {
            log.debug("[opencode-agy-acp] event subscription ended, reconnecting", err);
          }
        }
        if (abortController.signal.aborted) break;
        await sleepWithSignal(backoffMs, abortController.signal);
        if (!receivedAny) {
          backoffMs = Math.min(backoffMs * 2, EVENT_RECONNECT_MAX_MS);
        }
      }
    })();

    return async () => {
      catalogRefreshGen += 1;
      steerDeliveries.clear();
      abortController.abort();
      stopAccountWatch();
      oidcManager.disposeAll();
      questionBridge.cancelAll();
      setDebugOverride(undefined);
      await closeCatalogProbe(activeCatalogProbe);
      await subagentBridge?.close();
      await pool.closeAll();
    };
  },
};

export default AgyAcpPlugin;
