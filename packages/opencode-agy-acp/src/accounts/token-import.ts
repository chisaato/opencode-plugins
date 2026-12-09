import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expandRealHomeTemplate } from "./env.ts";
import { getTokenFilePath } from "./inspect.ts";
import type { ImportAgyTokenInput } from "./types.ts";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function normalizeImportedAgyTokenPayload(rawJsonText: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJsonText);
  } catch {
    throw new Error("Token 内容不是合法的 JSON 格式");
  }

  if (!isPlainObject(parsed)) {
    throw new Error("Token JSON 必须是对象结构");
  }

  if (isPlainObject(parsed.token)) {
    const accessToken = nonEmptyString(parsed.token.access_token);
    const refreshToken = nonEmptyString(parsed.token.refresh_token);
    if (!accessToken && !refreshToken) {
      throw new Error("Token JSON 中的 token 对象缺少 access_token 或 refresh_token");
    }
    return parsed;
  }

  const accessToken = nonEmptyString(parsed.access_token);
  const refreshToken = nonEmptyString(parsed.refresh_token);
  if (!accessToken && !refreshToken) {
    throw new Error("Token JSON 缺少有效的 token.access_token 或 token.refresh_token 字段");
  }

  const tokenType = nonEmptyString(parsed.token_type);
  const expiry = parsed.expiry ?? parsed.expiry_date ?? parsed.expires_at;
  const email = nonEmptyString(parsed.id_token_email) ?? nonEmptyString(parsed.email);

  return {
    ...(email ? { id_token_email: email } : {}),
    token: {
      ...(accessToken ? { access_token: accessToken } : {}),
      ...(refreshToken ? { refresh_token: refreshToken } : {}),
      ...(tokenType ? { token_type: tokenType } : {}),
      ...(typeof expiry === "string" || typeof expiry === "number" ? { expiry } : {}),
    },
  };
}

export function resolveImportedAgyTokenPayload(
  input: ImportAgyTokenInput,
  realHome: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, unknown> {
  const tokenJson = input.tokenJson?.trim();
  const sourcePath = input.sourcePath?.trim();

  if (!tokenJson && !sourcePath) {
    throw new Error("请粘贴 Token JSON 内容，或填写本地 Token 文件路径");
  }
  if (tokenJson && sourcePath) {
    throw new Error("请只选择粘贴 Token JSON 或填写文件路径其中一种方式");
  }

  let rawText: string;
  if (tokenJson) {
    rawText = tokenJson;
  } else {
    const p = platform === "win32" ? path.win32 : path.posix;
    const expanded = expandRealHomeTemplate(sourcePath!, realHome, platform);
    const resolvedPath = p.resolve(expanded);
    try {
      rawText = readFileSync(resolvedPath, "utf8");
    } catch (err) {
      throw new Error(
        `读取 Token 文件失败 (${resolvedPath}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return normalizeImportedAgyTokenPayload(rawText);
}

export function writeAccountTokenFile(targetHome: string, payload: Record<string, unknown>): string {
  const tokenPath = getTokenFilePath(targetHome);
  mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${tokenPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmpPath, tokenPath);
  return tokenPath;
}
