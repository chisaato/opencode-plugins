const INLINE_RETRY_LINE_SINGLE_RE =
  /^[ \t]*⚠\ufe0f?\s*(?:API error\s*\(attempt\s+\d+\s*\/\s*\d+\)[^\r\n]*|[^\r\n]*\bretrying\b[^\r\n]*)$/i;

const INLINE_TERMINAL_QUOTA_NOTICE_RE =
  /^[ \t]*⚠\ufe0f?\s*[^\r\n]*\bquota\s+(?:has\s+been\s+)?(?:reached|exhausted|exceeded)\b[^\r\n]*$/i;

const INLINE_TERMINAL_RATE_LIMIT_NOTICE_RE =
  /^[ \t]*⚠\ufe0f?\s*(?:(?:API error|Error|Upstream error)[:\s]+|(?:[A-Z0-9_]+\s*)?\(code 429\):\s*)?(?:RESOURCE_EXHAUSTED|\b429\b|rate[- ]?limit|too many requests)[^\r\n]*$/i;

const INLINE_TERMINAL_AUTH_NOTICE_RE =
  /^[ \t]*⚠\ufe0f?\s*[^\r\n]*?(?:authentication required|not logged in|login required|invalid_grant)[^\r\n]*$/i;

const INLINE_TERMINAL_CODED_ERROR_NOTICE_RE =
  /^[ \t]*⚠\ufe0f?\s*[A-Z0-9][A-Z0-9_]*\s*\(code \d{3}\):\s*[^\r\n]+$/;

const INLINE_TERMINAL_EXECUTOR_NOTICE_RE =
  /^[ \t]*⚠\ufe0f?\s*(?:agent executor error|failed to construct executor):\s*[^\r\n]+$/i;

const CODE_FENCE_TOGGLE_LINE_RE = /^[ \t]*`{3,}/;

function isInlineTerminalSoftErrorNotice(line: string): boolean {
  return (
    INLINE_TERMINAL_QUOTA_NOTICE_RE.test(line) ||
    INLINE_TERMINAL_RATE_LIMIT_NOTICE_RE.test(line) ||
    INLINE_TERMINAL_AUTH_NOTICE_RE.test(line) ||
    INLINE_TERMINAL_CODED_ERROR_NOTICE_RE.test(line) ||
    INLINE_TERMINAL_EXECUTOR_NOTICE_RE.test(line)
  );
}

function isInlineAgyNoticeLine(line: string): boolean {
  return INLINE_RETRY_LINE_SINGLE_RE.test(line) || isInlineTerminalSoftErrorNotice(line);
}

const RATE_LIMIT_HINT_RE =
  /\b429\b|RESOURCE_EXHAUSTED|rate[- ]?limit|too many requests|quota\s+(?:has\s+been\s+)?(?:reached|exhausted|exceeded)/i;

const QUOTA_EXHAUSTED_RE =
  /^[^\r\n]*?\bquota\s+(?:has\s+been\s+)?(?:reached|exhausted|exceeded)\b[\s\S]{0,300}?(?:resets\s+in\s+((?=\d)(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?)|upgrade\s+your\s+subscription)[^\r\n]*/im;

const STRICT_QUOTA_LINE_RE =
  /^(?:⚠\ufe0f?\s*)?(?:Model\s+|Your\s+|Account\s+|API\s+|You\s+have\s+)?[^\r\n`"]*\bquota\s+(?:has\s+been\s+)?(?:reached|exhausted|exceeded)\b[\s\S]{0,300}?(?:resets\s+in\s+((?=\d)(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?)|upgrade\s+your\s+subscription)[^\r\n]*/im;

const STRICT_RATE_LIMIT_RE =
  /^⚠\ufe0f?\s*(?:API error[^\r\n]*|(?:[A-Z][A-Z0-9_]*\s*)?\(code 429\):\s*)?(?:RESOURCE_EXHAUSTED|\b429\b|rate[- ]?limit|too many requests)[^\r\n]*/im;

const SHORT_STANDALONE_RATE_LIMIT_RE =
  /^\s*(?:⚠\ufe0f?\s*)?(?:(?:API error|Error|Upstream error)[:\s]+)?(?:RESOURCE_EXHAUSTED(?::|\b)|\b429\b(?:\s+Too Many Requests|\s+RESOURCE_EXHAUSTED|:)|rate[- ]?limit\s+exceeded\b)[^\r\n]*$/im;

const STRICT_AUTH_REQUIRED_RE =
  /^⚠\ufe0f?\s*[^\r\n]*?(?:authentication required|not logged in|login required|invalid_grant)[^\r\n]*/im;

const SHORT_STANDALONE_AUTH_REQUIRED_RE =
  /^\s*(?:⚠\ufe0f?\s*)?(?:Error:\s*)?(?:authentication required|not logged in|login required|invalid_grant)\b[^\r\n]*$/im;

const STRICT_CODED_BACKEND_ERROR_RE =
  /^⚠\ufe0f?\s*([A-Z0-9][A-Z0-9_]*)\s*\(code (\d{3})\):\s*(.+)/m;

const STRICT_EXECUTOR_ERROR_RE =
  /^(?:⚠\ufe0f?\s*)?((?:agent executor error|failed to construct executor):\s*[^\r\n]+)/im;

const FENCED_CODE_BLOCK_RE = /```[\s\S]*?```/g;

const SOFT_ERROR_TAIL_WINDOW_CHARS = 1_200;
const MAX_PENDING_NOTICE_LINE_CHARS = 2_048;
const MIN_QUOTA_COOLDOWN_MS = 5_000;
const MAX_QUOTA_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1_000;
const DEFAULT_QUOTA_COOLDOWN_MS = 60_000;

export interface InlineRetryNoticeExtraction {
  cleanText: string;
  notices: string[];
  isRateLimited: boolean;
}

function extractInlineNoticesWithFenceState(
  chunk: string,
  initialInCodeFence: boolean,
): InlineRetryNoticeExtraction & { nextInCodeFence: boolean } {
  if (!chunk) {
    return {
      cleanText: chunk,
      notices: [],
      isRateLimited: false,
      nextInCodeFence: initialInCodeFence,
    };
  }
  if (!chunk.includes("⚠") && !chunk.includes("```")) {
    return {
      cleanText: chunk,
      notices: [],
      isRateLimited: false,
      nextInCodeFence: initialInCodeFence,
    };
  }

  const notices: string[] = [];
  let isRateLimited = false;
  let inCodeFence = initialInCodeFence;

  // 逐段扫描行与行尾换行符，跳过代码块示例，仅移除匹配重试或终态软错误特征的 ⚠ 告警行
  const tokens: Array<{ line: string; eol: string }> = [];
  let cursor = 0;
  while (cursor < chunk.length) {
    const nlIdx = chunk.indexOf("\n", cursor);
    if (nlIdx === -1) {
      tokens.push({ line: chunk.slice(cursor), eol: "" });
      break;
    }
    const hasCr = nlIdx > cursor && chunk[nlIdx - 1] === "\r";
    const lineEnd = hasCr ? nlIdx - 1 : nlIdx;
    tokens.push({
      line: chunk.slice(cursor, lineEnd),
      eol: hasCr ? "\r\n" : "\n",
    });
    cursor = nlIdx + 1;
  }

  const kept: Array<{ line: string; eol: string }> = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (CODE_FENCE_TOGGLE_LINE_RE.test(token.line)) {
      inCodeFence = !inCodeFence;
      kept.push({ line: token.line, eol: token.eol });
      continue;
    }
    if (!inCodeFence && isInlineAgyNoticeLine(token.line)) {
      const normalized = token.line.trim();
      notices.push(normalized);
      if (RATE_LIMIT_HINT_RE.test(normalized)) {
        isRateLimited = true;
      }
      // AGY 常以 "\n⚠ API error ...\n" 包裹告警；若前导为空行且位于开头则一并消去多余空换行
      if (
        kept.length === 1 &&
        kept[0]!.line === "" &&
        kept[0]!.eol !== "" &&
        token.eol !== ""
      ) {
        kept.pop();
      } else if (token.eol === "" && kept.length > 0) {
        // 若告警行位于块末尾且无尾随换行，消去前一行专门为告警引出的尾换行
        const prev = kept[kept.length - 1]!;
        if (prev.line === "" && kept.length === 1) {
          kept.pop();
        } else {
          prev.eol = "";
        }
      }
      continue;
    }
    kept.push({ line: token.line, eol: token.eol });
  }

  const cleanText = kept.map((t) => t.line + t.eol).join("");
  return { cleanText, notices, isRateLimited, nextInCodeFence: inCodeFence };
}

// 从单个流式文本块中剥离 AGY 混入正文的 ⚠ 重试及终态软错误告警行，保留周围正常正文换行结构
export function extractInlineRetryNotice(chunk: string): InlineRetryNoticeExtraction {
  const { cleanText, notices, isRateLimited } = extractInlineNoticesWithFenceState(chunk, false);
  return { cleanText, notices, isRateLimited };
}

// 跨 chunk 边界收集并剥离流式重试与终态软错误告警行，避免半截 ⚠ 行泄漏进正式回复
export class AgyTurnNoticeCollector {
  private pendingWarnLine = "";
  private inCodeFence = false;
  private readonly notices: string[] = [];
  private rateLimited = false;

  push(chunk: string): string {
    if (!chunk) return "";
    let input = this.pendingWarnLine + chunk;
    this.pendingWarnLine = "";

    const lastNl = input.lastIndexOf("\n");
    const tail = lastNl === -1 ? input : input.slice(lastNl + 1);
    if (/^[ \t]*⚠/.test(tail) && tail.length <= MAX_PENDING_NOTICE_LINE_CHARS) {
      const prefix = lastNl === -1 ? "" : input.slice(0, lastNl + 1);
      if (prefix === "\n" || prefix === "\r\n") {
        this.pendingWarnLine = input;
        input = "";
      } else {
        this.pendingWarnLine = tail;
        input = prefix;
      }
    }

    if (!input) return "";
    return this.consumeCompleteChunk(input);
  }

  flush(): string {
    if (!this.pendingWarnLine) return "";
    const tail = this.pendingWarnLine;
    this.pendingWarnLine = "";
    return this.consumeCompleteChunk(tail);
  }

  getLastNotice(): string | undefined {
    return this.notices.length > 0 ? this.notices[this.notices.length - 1] : undefined;
  }

  getNotices(): string[] {
    return [...this.notices];
  }

  isRateLimited(): boolean {
    return this.rateLimited;
  }

  private consumeCompleteChunk(input: string): string {
    const extracted = extractInlineNoticesWithFenceState(input, this.inCodeFence);
    this.inCodeFence = extracted.nextInCodeFence;
    if (extracted.notices.length > 0) {
      this.notices.push(...extracted.notices);
    }
    if (extracted.isRateLimited) {
      this.rateLimited = true;
    }
    return extracted.cleanText;
  }
}

// 解析形如 "153h38m14s" / "45m" / "30s" 的配额重置倒计时为毫秒数
export function parseResetDurationMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const re = /^(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m(?!s))?\s*(?:(\d+(?:\.\d+)?)\s*s)?\s*(?:(\d+)\s*ms)?$/i;
  const match = re.exec(trimmed);
  if (!match) return undefined;

  const [, days, hours, minutes, seconds, millis] = match;
  if (!days && !hours && !minutes && !seconds && !millis) {
    return undefined;
  }

  let totalMs = 0;
  if (days) totalMs += Number(days) * 24 * 60 * 60 * 1_000;
  if (hours) totalMs += Number(hours) * 60 * 60 * 1_000;
  if (minutes) totalMs += Number(minutes) * 60 * 1_000;
  if (seconds) totalMs += Math.round(Number(seconds) * 1_000);
  if (millis) totalMs += Number(millis);
  return totalMs > 0 ? totalMs : undefined;
}

export function formatCooldownDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.ceil(ms / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;

  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);
  return parts.join("");
}

export type AgySoftErrorKind =
  | "rate_limit"
  | "quota_exhausted"
  | "auth_required"
  | "executor_error"
  | "refusal"
  | "empty_turn";

export interface AgyTurnSoftError {
  kind: AgySoftErrorKind;
  message: string;
  resetsInMs?: number;
  statusCode?: number;
}

export interface ClassifyAgyTurnSoftErrorParams {
  fullText: string;
  hadToolCalls: boolean;
  hadThought: boolean;
  stopReason: string;
  lastNotice?: string;
}

function classifyRuntimeNoticeAsError(notice: string): AgyTurnSoftError | undefined {
  const trimmed = notice.trim();
  if (!trimmed) return undefined;

  const quotaMatch = QUOTA_EXHAUSTED_RE.exec(trimmed) ?? INLINE_TERMINAL_QUOTA_NOTICE_RE.exec(trimmed);
  if (quotaMatch) {
    const durationMatch = /resets\s+in\s+((?=\d)(?:\d+d)?(?:\d+h)?(?:\d+m)?(?:\d+s)?)/i.exec(
      trimmed,
    );
    const resetsInMs = parseResetDurationMs(durationMatch?.[1]);
    return {
      kind: "quota_exhausted",
      message: trimmed,
      statusCode: 429,
      ...(resetsInMs !== undefined ? { resetsInMs } : {}),
    };
  }

  const authMatch = STRICT_AUTH_REQUIRED_RE.exec(trimmed);
  if (authMatch) {
    return {
      kind: "auth_required",
      message: trimmed,
      statusCode: 401,
    };
  }

  const codedMatch = STRICT_CODED_BACKEND_ERROR_RE.exec(trimmed);
  if (codedMatch && !INLINE_RETRY_LINE_SINGLE_RE.test(trimmed)) {
    const statusCode = Number(codedMatch[2]);
    if (statusCode === 429 || RATE_LIMIT_HINT_RE.test(trimmed)) {
      return {
        kind: "rate_limit",
        message: trimmed,
        statusCode: 429,
      };
    }
    if (statusCode === 401) {
      return {
        kind: "auth_required",
        message: trimmed,
        statusCode: 401,
      };
    }
    return {
      kind: "executor_error",
      message: trimmed,
      ...(Number.isFinite(statusCode) ? { statusCode } : {}),
    };
  }

  if (RATE_LIMIT_HINT_RE.test(trimmed)) {
    return {
      kind: "rate_limit",
      message: trimmed,
      statusCode: 429,
    };
  }

  const execMatch = STRICT_EXECUTOR_ERROR_RE.exec(trimmed);
  if (execMatch) {
    return {
      kind: "executor_error",
      message: execMatch[1]!.trim(),
    };
  }

  return undefined;
}

// 对 AGY 以正常 stopReason 结束的软失败回合做分级识别，并在有思考/工具活动时收紧窗口防止正常讨论误伤
export function classifyAgyTurnSoftError(
  params: ClassifyAgyTurnSoftErrorParams,
): AgyTurnSoftError | undefined {
  const { fullText, hadToolCalls, hadThought, stopReason, lastNotice } = params;
  const trimmedFull = fullText.trim();

  if (stopReason === "refusal") {
    return {
      kind: "refusal",
      message: trimmedFull || "Antigravity model refused to fulfill the request.",
    };
  }

  // 若本轮拦截到了非重试类的终态 ⚠ 软错误告警，优先还原对应错误类型（即使前序已有思考或工具调用）
  if (
    lastNotice &&
    !INLINE_RETRY_LINE_SINGLE_RE.test(lastNotice) &&
    isInlineTerminalSoftErrorNotice(lastNotice)
  ) {
    const terminalNoticeClassified = classifyRuntimeNoticeAsError(lastNotice);
    if (terminalNoticeClassified) return terminalNoticeClassified;
  }

  if (stopReason === "end_turn" && !trimmedFull && !hadToolCalls && !hadThought) {
    if (lastNotice) {
      const noticeClassified = classifyRuntimeNoticeAsError(lastNotice);
      if (noticeClassified) return noticeClassified;
      return {
        kind: "empty_turn",
        message: `Antigravity returned an empty turn (last runtime notice: ${lastNotice.trim()})`,
      };
    }
    return {
      kind: "empty_turn",
      message: "Antigravity returned an empty turn without text, thoughts, or tool calls.",
    };
  }

  if (!trimmedFull) return undefined;

  const strictTailOnly =
    hadToolCalls || hadThought || fullText.length > SOFT_ERROR_TAIL_WINDOW_CHARS;
  // 有思考或工具调用的正常回答可能包含演示错误的 Markdown 代码块，剥离代码块并仅看尾部窗口防止误判
  const candidateText = strictTailOnly
    ? fullText.slice(-SOFT_ERROR_TAIL_WINDOW_CHARS).replace(FENCED_CODE_BLOCK_RE, "")
    : fullText;

  const quotaRe = strictTailOnly ? STRICT_QUOTA_LINE_RE : QUOTA_EXHAUSTED_RE;
  const quotaMatch = quotaRe.exec(candidateText);
  if (quotaMatch) {
    const resetsInMs = parseResetDurationMs(quotaMatch[1]);
    return {
      kind: "quota_exhausted",
      message: quotaMatch[0].trim(),
      statusCode: 429,
      ...(resetsInMs !== undefined ? { resetsInMs } : {}),
    };
  }

  const rateLimitMatch =
    STRICT_RATE_LIMIT_RE.exec(candidateText) ??
    (!strictTailOnly ? SHORT_STANDALONE_RATE_LIMIT_RE.exec(candidateText) : null);
  if (rateLimitMatch) {
    return {
      kind: "rate_limit",
      message: rateLimitMatch[0].trim(),
      statusCode: 429,
    };
  }

  const authMatch =
    STRICT_AUTH_REQUIRED_RE.exec(candidateText) ??
    (!strictTailOnly ? SHORT_STANDALONE_AUTH_REQUIRED_RE.exec(candidateText) : null);
  if (authMatch) {
    return {
      kind: "auth_required",
      message: authMatch[0].trim(),
      statusCode: 401,
    };
  }

  const codedMatch = STRICT_CODED_BACKEND_ERROR_RE.exec(candidateText);
  if (codedMatch) {
    const statusCode = Number(codedMatch[2]);
    if (statusCode === 429) {
      return {
        kind: "rate_limit",
        message: codedMatch[0].trim(),
        statusCode: 429,
      };
    }
    if (statusCode === 401) {
      return {
        kind: "auth_required",
        message: codedMatch[0].trim(),
        statusCode: 401,
      };
    }
    return {
      kind: "executor_error",
      message: codedMatch[0].trim(),
      ...(Number.isFinite(statusCode) ? { statusCode } : {}),
    };
  }

  const execMatch = STRICT_EXECUTOR_ERROR_RE.exec(candidateText);
  if (execMatch) {
    return {
      kind: "executor_error",
      message: execMatch[1]!.trim(),
    };
  }

  return undefined;
}

interface QuotaCooldownRecord {
  resetsAt: number;
  message: string;
}

export class AgyQuotaCooldownError extends Error {
  readonly statusCode = 429;
  readonly accountId: string;
  readonly modelId: string;
  readonly resetsAt: number;
  readonly resetsInMs: number;

  constructor(params: {
    accountId: string;
    modelId: string;
    resetsAt: number;
    remainingMs: number;
    originalMessage: string;
  }) {
    const formatted = formatCooldownDuration(params.remainingMs);
    const detail = params.originalMessage ? ` (${params.originalMessage})` : "";
    super(
      `Antigravity quota cooldown active for model "${params.modelId}" on account "${params.accountId}": resets in ${formatted}${detail}`,
    );
    this.name = "AgyQuotaCooldownError";
    this.accountId = params.accountId;
    this.modelId = params.modelId;
    this.resetsAt = params.resetsAt;
    this.resetsInMs = params.remainingMs;
  }
}

// 进程内按 (accountId, modelId) 记忆配额耗尽窗口，避免冷却期内继续向已耗尽模型空跑请求
export class AgyQuotaMemo {
  private readonly accounts = new Map<string, Map<string, QuotaCooldownRecord>>();

  recordExhausted(
    accountId: string,
    modelId: string,
    resetsInMs: number,
    message: string,
    now = Date.now(),
  ): void {
    const normalizedDuration = Number.isFinite(resetsInMs) && resetsInMs > 0
      ? Math.round(resetsInMs)
      : DEFAULT_QUOTA_COOLDOWN_MS;
    const clampedMs = Math.min(
      MAX_QUOTA_COOLDOWN_MS,
      Math.max(MIN_QUOTA_COOLDOWN_MS, normalizedDuration),
    );

    let models = this.accounts.get(accountId);
    if (!models) {
      models = new Map();
      this.accounts.set(accountId, models);
    }
    models.set(modelId, {
      resetsAt: now + clampedMs,
      message: message.trim(),
    });
  }

  checkBlocked(
    accountId: string,
    modelId: string,
    now = Date.now(),
  ): AgyQuotaCooldownError | undefined {
    const models = this.accounts.get(accountId);
    if (!models) return undefined;

    const record = models.get(modelId);
    if (!record) return undefined;

    if (now >= record.resetsAt) {
      models.delete(modelId);
      if (models.size === 0) {
        this.accounts.delete(accountId);
      }
      return undefined;
    }

    return new AgyQuotaCooldownError({
      accountId,
      modelId,
      resetsAt: record.resetsAt,
      remainingMs: record.resetsAt - now,
      originalMessage: record.message,
    });
  }

  clearAccount(accountId: string): void {
    this.accounts.delete(accountId);
  }
}

export const defaultAgyQuotaMemo = new AgyQuotaMemo();
export const agyQuotaMemo = defaultAgyQuotaMemo;
