import type { AgyLaunchOverrides } from "./pool.ts";

export const DEFAULT_CLOUD_CODE_ENDPOINT = "https://daily-cloudcode-pa.googleapis.com";
export const BC_INLINE_HOST = "billion-context.inline";

export interface BillionContextOptions {
  billionContext?: boolean | string;
  processEnv?: NodeJS.ProcessEnv;
}

export function detectBillionContextProxy(
  env: NodeJS.ProcessEnv = process.env,
  explicit?: boolean | string,
): string | undefined {
  if (explicit === false) return undefined;
  const candidate =
    typeof explicit === "string" && explicit.trim()
      ? explicit.trim()
      : env.BILLION_CONTEXT_PROXY?.trim();
  if (!candidate) return undefined;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return undefined;
    }
    if (parsed.hostname.toLowerCase() === BC_INLINE_HOST) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function wrapBillionContextUpstream(proxyOrigin: string, upstream: string): string {
  const cleanOrigin = proxyOrigin.replace(/\/+$/, "");
  const cleanUpstream = upstream.replace(/\/+$/, "");
  if (cleanUpstream.includes("/bili/")) {
    return cleanUpstream;
  }
  return `${cleanOrigin}/bili/${cleanUpstream}`;
}

export function buildBillionContextLaunchConfig(
  accountEnv: NodeJS.ProcessEnv,
  options: BillionContextOptions = {},
): AgyLaunchOverrides {
  const env = options.processEnv ?? process.env;
  const proxyOrigin = detectBillionContextProxy(env, options.billionContext);
  if (!proxyOrigin) return {};

  const upstream = accountEnv.CLOUD_CODE_URL?.trim() || DEFAULT_CLOUD_CODE_ENDPOINT;
  const wrapped = wrapBillionContextUpstream(proxyOrigin, upstream);
  return {
    extraArgs: ["--cloud_code_endpoint", wrapped],
    extraEnv: { CLOUD_CODE_URL: wrapped },
  };
}
