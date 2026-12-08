import { readFileSync } from "node:fs";
import path from "node:path";
import type { AgyAccountInspection } from "./types.ts";

interface StoredOAuthTokenFile {
  token?: {
    access_token?: unknown;
    refresh_token?: unknown;
    expiry?: unknown;
  };
  id_token_email?: unknown;
}

export function getTokenFilePath(home: string): string {
  return path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

function parseExpiryMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw);
    if (!Number.isNaN(ms)) return ms;
  }
  return undefined;
}

// 仅只读解析本地 token 文件，绝不调用外部命令、不触发刷新、不弹浏览器
export function inspectAccountStatus(
  account: { isDefault: boolean; home: string },
  nowMs = Date.now(),
): AgyAccountInspection {
  const tokenPath = getTokenFilePath(account.home);
  let raw: string;
  try {
    raw = readFileSync(tokenPath, "utf8");
  } catch {
    return {
      status: account.isDefault ? "system_keyring" : "unauthenticated",
      tokenPath,
    };
  }

  let parsed: StoredOAuthTokenFile;
  try {
    parsed = JSON.parse(raw) as StoredOAuthTokenFile;
  } catch {
    return {
      status: account.isDefault ? "system_keyring" : "unauthenticated",
      tokenPath,
    };
  }

  const email =
    typeof parsed.id_token_email === "string" && parsed.id_token_email.trim()
      ? parsed.id_token_email.trim()
      : undefined;
  const token = parsed.token ?? {};
  const accessToken = typeof token.access_token === "string" ? token.access_token.trim() : "";
  const refreshToken = typeof token.refresh_token === "string" ? token.refresh_token.trim() : "";
  const expiresAt = parseExpiryMs(token.expiry);

  if (!accessToken && !refreshToken) {
    return {
      status: "unauthenticated",
      ...(email ? { email } : {}),
      tokenPath,
    };
  }

  if (expiresAt !== undefined && expiresAt <= nowMs && !refreshToken) {
    return {
      status: "expired",
      ...(email ? { email } : {}),
      expiresAt,
      tokenPath,
    };
  }

  return {
    status: "signed_in",
    ...(email ? { email } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    tokenPath,
  };
}
