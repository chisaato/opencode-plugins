const PREAMBLE_PREFIX =
  "The following is a <SYSTEM_MESSAGE> not actually sent by the user";
const TAG_OPEN = "<SYSTEM_MESSAGE>";
const TAG_CLOSE = "</SYSTEM_MESSAGE>";

// 独立唤醒块必须紧跟内部系统消息头，避免将正文中正常讨论 <SYSTEM_MESSAGE> 的文本误判为唤醒块
const STANDALONE_WAKEUP_PREFIXES = [
  "<SYSTEM_MESSAGE>\n[Message]",
  "<SYSTEM_MESSAGE>\r\n[Message]",
  "<SYSTEM_MESSAGE>\nBROWSER_HOST_FACTS",
  "<SYSTEM_MESSAGE>\r\nBROWSER_HOST_FACTS",
] as const;

const MAX_PREAMBLE_GAP_CHARS = 256;
export const DEFAULT_MAX_SANITIZER_BUFFER_CHARS = 32_768;

type CandidateStatus =
  | { kind: "matched"; end: number }
  | { kind: "need_more" }
  | { kind: "mismatch" }
  | { kind: "overflow" };

function findNextCandidateIndex(text: string, fromIndex = 0): number {
  for (let i = fromIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === "T" || ch === "<") return i;
  }
  return -1;
}

function classifyPreambleCandidate(
  buf: string,
  isFlushing: boolean,
  maxBufferChars: number,
): CandidateStatus {
  if (buf.length < PREAMBLE_PREFIX.length) {
    if (!PREAMBLE_PREFIX.startsWith(buf)) return { kind: "mismatch" };
    return isFlushing ? { kind: "mismatch" } : { kind: "need_more" };
  }

  if (!buf.startsWith(PREAMBLE_PREFIX)) {
    return { kind: "mismatch" };
  }

  const openIdx = buf.indexOf(TAG_OPEN, PREAMBLE_PREFIX.length);
  const firstCloseAfterPreamble = buf.indexOf(TAG_CLOSE, PREAMBLE_PREFIX.length);

  if (openIdx === -1) {
    if (firstCloseAfterPreamble !== -1) return { kind: "mismatch" };
    const tailLen = buf.length - PREAMBLE_PREFIX.length;
    if (tailLen > MAX_PREAMBLE_GAP_CHARS + TAG_OPEN.length) {
      return { kind: "mismatch" };
    }
    if (isFlushing) return { kind: "mismatch" };
    if (buf.length > maxBufferChars) return { kind: "overflow" };
    return { kind: "need_more" };
  }

  if (openIdx - PREAMBLE_PREFIX.length > MAX_PREAMBLE_GAP_CHARS) {
    return { kind: "mismatch" };
  }
  if (firstCloseAfterPreamble !== -1 && firstCloseAfterPreamble < openIdx) {
    return { kind: "mismatch" };
  }

  const closeIdx = buf.indexOf(TAG_CLOSE, openIdx + TAG_OPEN.length);
  if (closeIdx !== -1) {
    return { kind: "matched", end: closeIdx + TAG_CLOSE.length };
  }

  if (isFlushing) return { kind: "overflow" };
  if (buf.length > maxBufferChars) return { kind: "overflow" };
  return { kind: "need_more" };
}

function classifyStandaloneCandidate(
  buf: string,
  isFlushing: boolean,
  maxBufferChars: number,
): CandidateStatus {
  const matchedHeader = STANDALONE_WAKEUP_PREFIXES.find((p) => buf.startsWith(p));
  if (matchedHeader) {
    const closeIdx = buf.indexOf(TAG_CLOSE, matchedHeader.length);
    if (closeIdx !== -1) {
      return { kind: "matched", end: closeIdx + TAG_CLOSE.length };
    }
    if (isFlushing || buf.length > maxBufferChars) {
      return { kind: "overflow" };
    }
    return { kind: "need_more" };
  }

  const isPartialPrefix = STANDALONE_WAKEUP_PREFIXES.some((p) => p.startsWith(buf));
  if (!isPartialPrefix) {
    return { kind: "mismatch" };
  }
  return isFlushing ? { kind: "mismatch" } : { kind: "need_more" };
}

function classifyCandidateAtStart(
  buf: string,
  isFlushing: boolean,
  maxBufferChars: number,
): CandidateStatus {
  if (buf[0] === "T") {
    return classifyPreambleCandidate(buf, isFlushing, maxBufferChars);
  }
  if (buf[0] === "<") {
    return classifyStandaloneCandidate(buf, isFlushing, maxBufferChars);
  }
  return { kind: "mismatch" };
}

export interface StreamSanitizerOptions {
  maxBufferChars?: number;
}

// 跨流式碎片剥离 AGY 唤醒后模型反刍的内部 <SYSTEM_MESSAGE> 块，未闭合或失配时原样回吐
export class StreamSanitizer {
  private readonly maxBufferChars: number;
  private buffer = "";
  private trailingNewlinesToStrip = 0;

  constructor(options?: number | StreamSanitizerOptions) {
    const configured =
      typeof options === "number" ? options : options?.maxBufferChars;
    this.maxBufferChars =
      typeof configured === "number" && configured > 0
        ? Math.floor(configured)
        : DEFAULT_MAX_SANITIZER_BUFFER_CHARS;
  }

  push(chunk: string): string {
    if (!chunk) return "";
    this.buffer += chunk;
    return this.drain(false);
  }

  flush(): string {
    if (!this.buffer) {
      this.trailingNewlinesToStrip = 0;
      return "";
    }
    const remaining = this.drain(true);
    this.trailingNewlinesToStrip = 0;
    return remaining;
  }

  private drain(isFlushing: boolean): string {
    let out = "";

    while (this.buffer.length > 0) {
      if (this.trailingNewlinesToStrip > 0) {
        if (this.buffer.startsWith("\r\n")) {
          this.buffer = this.buffer.slice(2);
          this.trailingNewlinesToStrip--;
          continue;
        }
        if (this.buffer === "\r" && !isFlushing) {
          break;
        }
        if (this.buffer.startsWith("\n")) {
          this.buffer = this.buffer.slice(1);
          this.trailingNewlinesToStrip--;
          continue;
        }
        this.trailingNewlinesToStrip = 0;
      }

      const candidateIdx = findNextCandidateIndex(this.buffer);
      if (candidateIdx === -1) {
        out += this.buffer;
        this.buffer = "";
        break;
      }
      if (candidateIdx > 0) {
        out += this.buffer.slice(0, candidateIdx);
        this.buffer = this.buffer.slice(candidateIdx);
      }

      const status = classifyCandidateAtStart(
        this.buffer,
        isFlushing,
        this.maxBufferChars,
      );
      if (status.kind === "matched") {
        this.buffer = this.buffer.slice(status.end);
        this.trailingNewlinesToStrip = 2;
        continue;
      }
      if (status.kind === "need_more") {
        break;
      }
      if (status.kind === "overflow") {
        out += this.buffer;
        this.buffer = "";
        break;
      }

      // 当前起点失配时仅吐出首字符并继续跳往下一个候选起点，防止重叠前缀漏检
      out += this.buffer[0];
      this.buffer = this.buffer.slice(1);
    }

    return out;
  }
}
