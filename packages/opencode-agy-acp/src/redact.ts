const REDACTED = "[REDACTED]";

const GOOGLE_ACCESS_TOKEN_RE = /\bya29\.[A-Za-z0-9._-]+/g;
const GOOGLE_REFRESH_TOKEN_RE = /(?<![/A-Za-z0-9_])1\/\/[A-Za-z0-9._-]+/g;
const GOOGLE_API_KEY_RE = /\bAIza[0-9A-Za-z_-]{30,}/g;
const GOOGLE_CLIENT_SECRET_RE = /\bGOCSPX-[A-Za-z0-9_-]{16,}/g;
const BEARER_TOKEN_RE = /\b(Bearer\s+)(?!\[REDACTED\])([A-Za-z0-9._~+/=-]+)/gi;

const AUTH_SCHEME_PATTERN =
  "(?:Bearer|Basic|Digest|Token|Negotiate|OAuth|DPoP|AWS4-HMAC-SHA256|SCRAM-SHA-(?:1|256)|HOBA|Mutual)";

// 独立行 HTTP Authorization / Proxy-Authorization 头部保留认证方案名并将完整凭据体一并脱敏
const AUTH_HEADER_LINE_RE = new RegExp(
  `^([ \\t]*(?:proxy-)?authorization[ \\t]*:[ \\t]*)(?![ \\t])(?!(?:${AUTH_SCHEME_PATTERN}[ \\t]+)?\\[REDACTED\\]\\s*$)(?:(${AUTH_SCHEME_PATTERN})[ \\t]+)?([^\\r\\n]+)$`,
  "gim",
);

const INLINE_SINGLE_TOKEN_AUTH_RE =
  /\b((?:[A-Za-z0-9_.-]*?_)?(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:Bearer|Basic|Token|Negotiate|DPoP|HOBA|Mutual)\s+)(?!\[REDACTED\])([A-Za-z0-9._~+/=-]+)/gi;

const INLINE_PARAM_AUTH_RE =
  /\b((?:[A-Za-z0-9_.-]*?_)?(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:Digest|OAuth|AWS4-HMAC-SHA256|SCRAM-SHA-(?:1|256))\s+)(?!\[REDACTED\])([^"'\r\n;}]+)/gi;

// HTTP Cookie / Set-Cookie 头部通常包含分号与空格，按整行值脱敏避免遗漏后续键值对
const COOKIE_HEADER_LINE_RE =
  /^([ \t]*(?:set-)?cookie[ \t]*:[ \t]*)(?!\[REDACTED\])([^\r\n"']+)/gim;

const SECRET_KEY_PATTERN =
  "(?:[A-Za-z0-9_.-]*?_)?(?:access_token|refresh_token|id_token|api_key|apikey|client_secret|(?:proxy-)?authorization|cookie|set-cookie)";

const DOUBLE_QUOTED_SECRET_RE = new RegExp(
  `(${SECRET_KEY_PATTERN}["']?\\s*[:=]\\s*")(?!\\[REDACTED\\]"|${AUTH_SCHEME_PATTERN}\\s+\\[REDACTED\\]")((?:\\\\.|[^"\\\\\\r\\n])+)(")`,
  "gi",
);

const SINGLE_QUOTED_SECRET_RE = new RegExp(
  `(${SECRET_KEY_PATTERN}["']?\\s*[:=]\\s*')(?!\\[REDACTED\\]'|${AUTH_SCHEME_PATTERN}\\s+\\[REDACTED\\]')((?:\\\\.|[^'\\\\\\r\\n])+)(')`,
  "gi",
);

const UNQUOTED_SECRET_RE = new RegExp(
  `\\b(${SECRET_KEY_PATTERN}["']?\\s*[:=]\\s*)(?!\\s)(?!(?:${AUTH_SCHEME_PATTERN}\\s+)?\\[REDACTED\\])([^\\s"',&;}\\])]+)`,
  "gi",
);

// 对日志与 stderr 尾部中的令牌、密钥和认证键值做统一脱敏，防止凭据落盘或外泄
export function redactSecrets(text: string): string {
  if (!text) return text;

  return text
    .replace(GOOGLE_ACCESS_TOKEN_RE, REDACTED)
    .replace(GOOGLE_REFRESH_TOKEN_RE, REDACTED)
    .replace(GOOGLE_API_KEY_RE, REDACTED)
    .replace(GOOGLE_CLIENT_SECRET_RE, REDACTED)
    .replace(BEARER_TOKEN_RE, `$1${REDACTED}`)
    .replace(AUTH_HEADER_LINE_RE, (_, prefix: string, scheme: string | undefined) =>
      scheme ? `${prefix}${scheme} ${REDACTED}` : `${prefix}${REDACTED}`,
    )
    .replace(INLINE_SINGLE_TOKEN_AUTH_RE, `$1${REDACTED}`)
    .replace(DOUBLE_QUOTED_SECRET_RE, `$1${REDACTED}$3`)
    .replace(SINGLE_QUOTED_SECRET_RE, `$1${REDACTED}$3`)
    .replace(INLINE_PARAM_AUTH_RE, `$1${REDACTED}`)
    .replace(COOKIE_HEADER_LINE_RE, `$1${REDACTED}`)
    .replace(UNQUOTED_SECRET_RE, `$1${REDACTED}`);
}
