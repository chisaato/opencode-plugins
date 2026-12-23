import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { resolveStorageDir } from "../accounts/env.ts";
import { isPlainObject, stripUtf8Bom, writePrivateFileAtomic } from "../fs-private.ts";
import type { DiscoveredAgyModel } from "./protocol.ts";

export const CATALOG_CACHE_FILE_NAME = "catalog-cache.json";
const CATALOG_CACHE_VERSION = 1;

interface CatalogCacheAccountEntry {
  updatedAt: number;
  models: DiscoveredAgyModel[];
}

interface CatalogCachePayload {
  version: number;
  accounts: Record<string, CatalogCacheAccountEntry>;
}

export interface AgyCatalogCacheOptions {
  storageDir?: string;
  resolveStorageDir?: () => string;
  resolveStateDir?: () => string;
  cacheFilePath?: string;
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

function sanitizeModel(raw: unknown): DiscoveredAgyModel | null {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
  const description =
    typeof raw.description === "string" && raw.description.trim()
      ? raw.description.trim()
      : undefined;
  const thinkingOptions: string[] = [];
  if (Array.isArray(raw.thinkingOptions)) {
    const seen = new Set<string>();
    for (const item of raw.thinkingOptions) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      thinkingOptions.push(trimmed);
    }
  }
  return {
    id,
    name,
    ...(description ? { description } : {}),
    thinkingOptions,
  };
}

function cloneModels(models: readonly DiscoveredAgyModel[]): DiscoveredAgyModel[] {
  return models.map((model) => ({
    id: model.id,
    name: model.name,
    ...(model.description ? { description: model.description } : {}),
    thinkingOptions: [...model.thinkingOptions],
  }));
}

// 按账号持久化最近一次探测到的真实模型表，使插件冷启动或切号时无需等待子进程握手即可秒级加载模型列表
export class AgyCatalogCache {
  private readonly resolveFilePath: () => string;

  constructor(options?: string | (() => string) | AgyCatalogCacheOptions) {
    if (typeof options === "string") {
      const dir = path.resolve(options);
      this.resolveFilePath = () => path.join(dir, CATALOG_CACHE_FILE_NAME);
      return;
    }
    if (typeof options === "function") {
      this.resolveFilePath = () => path.join(options(), CATALOG_CACHE_FILE_NAME);
      return;
    }
    if (options?.cacheFilePath) {
      const fixedPath = path.resolve(options.cacheFilePath);
      this.resolveFilePath = () => fixedPath;
      return;
    }
    const dirResolver =
      options?.resolveStorageDir ??
      options?.resolveStateDir ??
      (() => resolveStorageDir(options?.storageDir, options?.baseEnv, options?.platform));
    this.resolveFilePath = () => path.join(dirResolver(), CATALOG_CACHE_FILE_NAME);
  }

  get cacheFilePath(): string {
    return this.resolveFilePath();
  }

  private readPayload(): CatalogCachePayload {
    const filePath = this.cacheFilePath;
    if (!existsSync(filePath)) {
      return { version: CATALOG_CACHE_VERSION, accounts: {} };
    }

    try {
      const raw = stripUtf8Bom(readFileSync(filePath, "utf8")).trim();
      if (!raw) {
        return { version: CATALOG_CACHE_VERSION, accounts: {} };
      }
      const parsed = JSON.parse(raw) as unknown;
      if (!isPlainObject(parsed) || !isPlainObject(parsed.accounts)) {
        return { version: CATALOG_CACHE_VERSION, accounts: {} };
      }

      const accounts: Record<string, CatalogCacheAccountEntry> = {};
      for (const [rawId, entry] of Object.entries(parsed.accounts)) {
        const accountId = rawId.trim();
        if (!accountId || !isPlainObject(entry) || !Array.isArray(entry.models)) continue;
        const models: DiscoveredAgyModel[] = [];
        for (const candidate of entry.models) {
          const model = sanitizeModel(candidate);
          if (model) models.push(model);
        }
        if (models.length === 0) continue;
        const updatedAt =
          typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
            ? entry.updatedAt
            : 0;
        accounts[accountId] = { updatedAt, models };
      }

      return { version: CATALOG_CACHE_VERSION, accounts };
    } catch {
      return { version: CATALOG_CACHE_VERSION, accounts: {} };
    }
  }

  private writePayload(payload: CatalogCachePayload): void {
    writePrivateFileAtomic(this.cacheFilePath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  load(accountId: string): DiscoveredAgyModel[] | undefined {
    const key = accountId.trim();
    if (!key) return undefined;
    const entry = this.readPayload().accounts[key];
    if (!entry || entry.models.length === 0) return undefined;
    return cloneModels(entry.models);
  }

  save(accountId: string, models: DiscoveredAgyModel[]): void {
    const key = accountId.trim();
    if (!key) return;
    const sanitized: DiscoveredAgyModel[] = [];
    for (const item of models) {
      const model = sanitizeModel(item);
      if (model) sanitized.push(model);
    }
    if (sanitized.length === 0) return;

    const payload = this.readPayload();
    payload.accounts[key] = {
      updatedAt: Date.now(),
      models: sanitized,
    };
    this.writePayload(payload);
  }
}
