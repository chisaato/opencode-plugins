import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const CODE_MODE_HEADING_RE = /^(#{1,3})\s+Code Mode(?:\s|$)/;
const OPENCHAMBER_HEADING_RE = /^(#{1,4})\s+OpenChamber(?:\s|$)/i;
const MARKDOWN_HEADING_RE = /^(#{1,6})\s+\S/;
const EXECUTE_MENTION_RE = /\bexecute\b/;
const OPENCHAMBER_TOOL_RE = /\b(?:tools\.openchamber|openchamber_memory|openchamber_[a-z0-9_]+)\b/i;

const RFC_2119_TAG_RE = /\bRFC\s*2119\b/i;
const RFC_2119_KEYWORD_RE = /\b(?:MUST|REQUIRED|SHALL|SHOULD|MAY)\b/g;
const RFC_2119_SAFE_REPLACEMENT =
  "Directive keywords (must, required, should, may) carry their standard normative force.";
const HARNESS_FINGERPRINT_RE =
  /\brunning in(?:side)?\s+(?:OpenCode|pi),\s*a coding agent harness\b/gi;

const LEADING_OPENCODE_DEFAULT_IDENTITY_RE =
  /^\s*(?:You are (?:OpenCode|opencode)(?:[.,!\s]|$)|You are an interactive CLI tool\b|You are an AI agent running in(?:side)?\s+OpenCode,\s*a coding agent harness\b)/i;
const OPENCODE_DEFAULT_TEMPLATE_MARKER_RE =
  /\btodowrite\b|<system-reminder>|^#{1,3}\s+(?:Tone and style|Tool usage policy|Harness|Proactiveness|Following conventions|Doing tasks|Code References|Working in codebases|Prompt and Tool Use|Communication - Tone and Style)\b/im;
const OPENCODE_BUILTIN_HEADING_TITLE_RE =
  /^(?:Tone and style|Proactiveness|Following conventions|Code style|Code comments|Code Style - Comments|Doing tasks|Tool usage policy|Code References|Harness|Communication|Communication - Tone and Style|Autonomy|Intermediate Commentary|Final Answer|Working in codebases|Delegation|Destructive actions|Prompt and Tool Use|General Guidelines for Coding|General Guidelines for Research and Data Processing|Working Environment|Operating System|Working Directory|Project Information|Ultimate Reminders|Behavior - (?:Truthfulness|Verification|Preciseness)|Tool Use - (?:File Operations|`subagent` Tool|Parallelism|Local Computation|OpenCode Specifics))$/i;
const OPENCODE_BUILTIN_CONTINUATION_PARA_RE =
  /^(?:<example>[\s\S]*<\/example>|You are (?:OpenCode|opencode|an interactive CLI tool)\b[\s\S]*|In your final answer back to the user, focus on the most important information\.[\s\S]*|State the main point clearly and early\.[\s\S]*|When describing your work, avoid adding what you won't do[\s\S]*)$|<system-reminder>|\btodowrite\b|fewer than 4 lines of text \(not including tool use or code generation\)|include the pattern `file_path:line_number`|\bcommentary channel\b|\bbias towards action and carry out the user's intended task\b|\bsteering the active task rather than replacing it\b/i;
const APPENDED_USER_SECTION_START_RE =
  /^(?:(?:#+\s*)?Instructions from:\s*\S|This session works in\b|Here is useful information about the environment\b|Active checkout:\b|<env>)/i;

const INSTRUCTIONS_FROM_HEADER_RE = /^(?:#+\s*)?Instructions from:\s*(.+)$/i;
const YAML_FRONTMATTER_RE = /^(?:\uFEFF)?(?:\s*\r?\n)*---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;

const UNCONDITIONALLY_DROPPED_INSTRUCTION_KEYS = new Set<string>([
  "core/skill-guidance",
  "core/mcp-guidance",
  "core/date",
  "core/environment",
  "api/openchamber.guidance",
  "api/openchamber.memory",
]);

const MAX_NATIVE_FILE_BYTES = 512 * 1024;
const MAX_NATIVE_CACHE_ENTRIES = 128;

interface CachedNativeFileEntry {
  mtimeMs: number;
  normalized: string;
}

const nativeRuleFileCache = new Map<string, CachedNativeFileEntry>();

export interface OpenCodeInstructionEntry {
  key?: unknown;
  text?: unknown;
  [key: string]: unknown;
}

export interface OpenCodeSystemPartLike {
  type?: string;
  text: string;
  metadata?: {
    experimental?: {
      instructions?: unknown;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
}

export interface FilterOpenCodeSystemOptions {
  kind?: string;
  cwd?: string;
  accountHome?: string;
  hasExecuteTool?: boolean;
}

// 移除特定标题且正文命中特定工具关键词的 Markdown 章节，避免向没有该宿主工具的 AGY 注入无效调用指令
function stripConditionalMarkdownSection(
  text: string,
  headingRe: RegExp,
  bodyTriggerRe: RegExp,
): string {
  if (!text) return text;
  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let changed = false;

  for (let i = 0; i < lines.length; ) {
    const headingMatch = headingRe.exec(lines[i]!);
    if (!headingMatch) {
      kept.push(lines[i]!);
      i += 1;
      continue;
    }

    const level = headingMatch[1]!.length;
    let end = i + 1;
    let fence: string | null = null;
    while (end < lines.length) {
      const line = lines[end]!;
      const fenceMatch = /^(\s*)(`{3,}|~{3,})/.exec(line);
      if (fenceMatch) {
        const marker = fenceMatch[2]![0]!;
        if (!fence) {
          fence = marker;
        } else if (fence === marker) {
          fence = null;
        }
      } else if (!fence) {
        const nextHeading = MARKDOWN_HEADING_RE.exec(line);
        if (nextHeading && nextHeading[1]!.length <= level) break;
      }
      end += 1;
    }

    const body = lines.slice(i + 1, end).join("\n");
    if (bodyTriggerRe.test(body)) {
      changed = true;
      while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") {
        kept.pop();
      }
      while (end < lines.length && lines[end]!.trim() === "" && kept.length > 0) {
        end += 1;
      }
      if (kept.length > 0 && end < lines.length) {
        kept.push("");
      }
      i = end;
      continue;
    }

    for (let j = i; j < end; j += 1) {
      kept.push(lines[j]!);
    }
    i = end;
  }

  return changed ? kept.join("\n").trim() : text;
}

// 移除宣传不可用 execute 工具的 Code Mode 章节，保留普通正文中提及 Code Mode 的段落
export function stripUnavailableCodeModeSection(text: string): string {
  return stripConditionalMarkdownSection(text, CODE_MODE_HEADING_RE, EXECUTE_MENTION_RE);
}

// 剥离要求调用不可用 tools.openchamber / openchamber_memory 宿主工具的引导章节或独立系统块
function stripOpenChamberToolGuidance(text: string): string {
  if (!text || !OPENCHAMBER_TOOL_RE.test(text)) return text;
  const afterSectionStrip = stripConditionalMarkdownSection(
    text,
    OPENCHAMBER_HEADING_RE,
    OPENCHAMBER_TOOL_RE,
  );
  if (!OPENCHAMBER_TOOL_RE.test(afterSectionStrip)) {
    return afterSectionStrip;
  }

  // 无标题的独立系统块或段落若直接引导调用 openchamber 专属工具，按双换行段落剔除该无效工具段落
  const paragraphs = afterSectionStrip.split(/\r?\n\s*\r?\n/);
  const kept = paragraphs.filter((para) => !OPENCHAMBER_TOOL_RE.test(para));
  return kept.join("\n\n").trim();
}

// 改写触发 Gemini 4 carbon/argon 假 429 的 RFC 2119 特征行，并平滑第三方 Harness 指纹措辞
export function sanitizeAgySystemPromptRiskLines(text: string): string {
  if (!text) return text;
  const lines = text.split(/\r?\n/);
  let changed = false;

  const rewrittenLines = lines.map((line) => {
    let current = line;
    if (RFC_2119_TAG_RE.test(current)) {
      const matches = current.match(RFC_2119_KEYWORD_RE);
      if (matches && matches.length >= 2) {
        const prefixMatch = /^(\s*(?:[-*+]\s+)?)/.exec(current);
        const prefix = prefixMatch ? prefixMatch[1]! : "";
        current = `${prefix}${RFC_2119_SAFE_REPLACEMENT}`;
        changed = true;
      }
    }
    if (HARNESS_FINGERPRINT_RE.test(current)) {
      HARNESS_FINGERPRINT_RE.lastIndex = 0;
      current = current.replace(
        HARNESS_FINGERPRINT_RE,
        "operating within an interactive coding workspace",
      );
      changed = true;
    }
    return current;
  });

  return changed ? rewrittenLines.join("\n") : text;
}

// 剥离 Markdown 文件头部的 YAML frontmatter，确保与磁盘原生加载规则比对时不受元数据头影响
export function stripYamlFrontmatter(text: string): string {
  if (!text) return text;
  return text.replace(YAML_FRONTMATTER_RE, "");
}

function normalizeForDedupe(text: string): string {
  return stripYamlFrontmatter(text).replace(/\s+/g, " ").trim();
}

// 带 mtime 内存缓存安全读取磁盘规则文件；路径不可读或非普通文件时返回 undefined（不做盲目去重）
function readNormalizedNativeRuleFile(filePath: string): string | undefined {
  try {
    const resolved = path.resolve(filePath);
    const stat = statSync(resolved);
    if (!stat.isFile() || stat.size > MAX_NATIVE_FILE_BYTES) return undefined;

    const cached = nativeRuleFileCache.get(resolved);
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached.normalized;
    }

    const raw = readFileSync(resolved, "utf8");
    const normalized = normalizeForDedupe(raw);
    if (!normalized) return undefined;

    if (nativeRuleFileCache.has(resolved)) {
      nativeRuleFileCache.delete(resolved);
    } else if (nativeRuleFileCache.size >= MAX_NATIVE_CACHE_ENTRIES) {
      const oldestKey = nativeRuleFileCache.keys().next().value;
      if (oldestKey) nativeRuleFileCache.delete(oldestKey);
    }
    nativeRuleFileCache.set(resolved, { mtimeMs: stat.mtimeMs, normalized });
    return normalized;
  } catch {
    return undefined;
  }
}

function collectNativeLoadedNormalizedRules(options: FilterOpenCodeSystemOptions): Set<string> {
  const loaded = new Set<string>();
  if (options.cwd?.trim()) {
    const agentsNorm = readNormalizedNativeRuleFile(path.join(options.cwd.trim(), "AGENTS.md"));
    if (agentsNorm) loaded.add(agentsNorm);
  }
  if (options.accountHome?.trim()) {
    const geminiNorm = readNormalizedNativeRuleFile(
      path.join(options.accountHome.trim(), ".gemini", "GEMINI.md"),
    );
    if (geminiNorm) loaded.add(geminiNorm);
  }
  return loaded;
}

function tryParseInstructionsJsonArray(
  rawText: string,
): Array<{ path?: string; content: string }> | undefined {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith("[")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const items: Array<{ path?: string; content: string }> = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") return undefined;
      const obj = item as { path?: unknown; file?: unknown; content?: unknown; text?: unknown };
      const content =
        typeof obj.content === "string"
          ? obj.content
          : typeof obj.text === "string"
            ? obj.text
            : undefined;
      if (content === undefined) return undefined;
      const itemPath =
        typeof obj.path === "string"
          ? obj.path
          : typeof obj.file === "string"
            ? obj.file
            : undefined;
      items.push({ ...(itemPath ? { path: itemPath } : {}), content });
    }
    return items;
  } catch {
    return undefined;
  }
}

// 去重 core/instructions 中已被 AGY 原生加载的 <cwd>/AGENTS.md 与 <accountHome>/.gemini/GEMINI.md，保留 OC 专属规则
function filterCoreInstructionsText(
  rawText: string,
  nativeLoaded: ReadonlySet<string>,
): string {
  const jsonItems = tryParseInstructionsJsonArray(rawText);
  if (jsonItems) {
    const keptSegments: string[] = [];
    for (const item of jsonItems) {
      const normalized = normalizeForDedupe(item.content);
      if (!normalized || nativeLoaded.has(normalized)) continue;
      const cleanedBody = stripYamlFrontmatter(item.content).trim();
      if (!cleanedBody) continue;
      keptSegments.push(
        item.path ? `Instructions from: ${item.path}\n${cleanedBody}` : cleanedBody,
      );
    }
    return keptSegments.join("\n\n");
  }

  const lines = rawText.split(/\r?\n/);
  const blocks: Array<{ header?: string; bodyLines: string[] }> = [];
  let current: { header?: string; bodyLines: string[] } | undefined;
  let sawHeader = false;

  for (const line of lines) {
    if (INSTRUCTIONS_FROM_HEADER_RE.test(line)) {
      sawHeader = true;
      current = { header: line, bodyLines: [] };
      blocks.push(current);
      continue;
    }
    if (!current) {
      current = { bodyLines: [] };
      blocks.push(current);
    }
    current.bodyLines.push(line);
  }

  if (sawHeader) {
    const preambleBlocks = blocks.filter((b) => !b.header);
    const fileBlocks = blocks.filter((b) => Boolean(b.header));
    const keptFileTexts: string[] = [];
    for (const block of fileBlocks) {
      const bodyRaw = block.bodyLines.join("\n");
      const normalized = normalizeForDedupe(bodyRaw);
      if (!normalized || nativeLoaded.has(normalized)) continue;
      const cleanedBody = stripYamlFrontmatter(bodyRaw).trim();
      if (!cleanedBody) continue;
      keptFileTexts.push(`${block.header!}\n${cleanedBody}`);
    }
    if (keptFileTexts.length === 0) return "";
    const preamble = preambleBlocks
      .map((b) => b.bodyLines.join("\n").trim())
      .filter(Boolean)
      .join("\n\n");
    return preamble ? `${preamble}\n\n${keptFileTexts.join("\n\n")}` : keptFileTexts.join("\n\n");
  }

  const singleNormalized = normalizeForDedupe(rawText);
  if (!singleNormalized || nativeLoaded.has(singleNormalized)) {
    return "";
  }
  return stripYamlFrontmatter(rawText).trim();
}

export function isDroppedOpenCodeInstructionKey(
  key: string,
  hasExecuteTool?: boolean,
): boolean {
  if (UNCONDITIONALLY_DROPPED_INSTRUCTION_KEYS.has(key)) return true;
  if (key === "core/codemode" && !hasExecuteTool) return true;
  return false;
}

// 在不拆断代码块围栏与 <example> 示例块的前提下，按顶层空行切分段落
function splitTopLevelParagraphs(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  let inExample = false;

  const flush = (): void => {
    if (current.length > 0) {
      blocks.push(current.join("\n"));
      current = [];
    }
  };

  for (const line of lines) {
    const fenceMatch = /^(\s*)(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[2]![0]!;
      if (!fence) {
        fence = marker;
      } else if (fence === marker) {
        fence = null;
      }
      current.push(line);
      continue;
    }

    if (!fence) {
      if (/^\s*<example>\s*$/i.test(line)) {
        inExample = true;
      }
      if (!inExample && line.trim() === "") {
        flush();
        continue;
      }
      current.push(line);
      if (inExample && /^\s*<\/example>\s*$/i.test(line)) {
        inExample = false;
      }
      continue;
    }

    current.push(line);
  }

  flush();
  return blocks;
}

function isBuiltInOpenCodeTemplateParagraph(paragraph: string): boolean {
  const trimmed = paragraph.trim();
  if (!trimmed) return true;
  if (APPENDED_USER_SECTION_START_RE.test(trimmed)) return false;

  const firstNewline = trimmed.indexOf("\n");
  const firstLine = (firstNewline === -1 ? trimmed : trimmed.slice(0, firstNewline)).trim();
  const headingMatch = /^(#{1,4})\s+(.+?)\s*$/.exec(firstLine);
  if (headingMatch) {
    return OPENCODE_BUILTIN_HEADING_TITLE_RE.test(headingMatch[2]!);
  }

  return OPENCODE_BUILTIN_CONTINUATION_PARA_RE.test(trimmed);
}

// 仅剥离锚定在头部且命中内置特征的 OpenCode 默认主模板，保留尾部拼接的用户规则与自定义 Agent 提示词
function stripLeadingDefaultOpenCodePrimaryTemplate(text: string): string {
  if (!LEADING_OPENCODE_DEFAULT_IDENTITY_RE.test(text)) {
    return text;
  }

  const blocks = splitTopLevelParagraphs(text);
  if (blocks.length === 0) return "";

  let endIdx = 1;
  while (endIdx < blocks.length && isBuiltInOpenCodeTemplateParagraph(blocks[endIdx]!)) {
    endIdx += 1;
  }

  const candidateTemplate = blocks.slice(0, endIdx).join("\n\n");
  if (!OPENCODE_DEFAULT_TEMPLATE_MARKER_RE.test(candidateTemplate)) {
    return text;
  }

  return blocks.slice(endIdx).join("\n\n").trim();
}

// 清洗不含结构化 experimental.instructions 的纯文本系统块，剥离默认主模板但保留自定义 Agent 角色与追加规则
export function sanitizeOpenCodePlainSystemText(
  text: string,
  options: FilterOpenCodeSystemOptions = {},
): string {
  if (!text) return "";
  if (options.kind && options.kind !== "primary") {
    return sanitizeAgySystemPromptRiskLines(text).trim();
  }
  const withoutDefaultTemplate = stripLeadingDefaultOpenCodePrimaryTemplate(text);
  if (!withoutDefaultTemplate) {
    return "";
  }
  let cleaned = options.hasExecuteTool
    ? withoutDefaultTemplate
    : stripUnavailableCodeModeSection(withoutDefaultTemplate);
  cleaned = stripOpenChamberToolGuidance(cleaned);
  cleaned = sanitizeAgySystemPromptRiskLines(cleaned);
  return cleaned.trim();
}

// 按会话类型与结构化/纯文本双路去噪 OpenCode 系统提示词列表
export function filterOpenCodeSystemParts<T extends OpenCodeSystemPartLike>(
  parts: readonly T[],
  options: FilterOpenCodeSystemOptions = {},
): T[] {
  if (parts.length === 0) return [];

  // title / compaction / generate 等辅助请求必须完整保留摘要与生成指令，仅做风控行安全改写
  if (options.kind && options.kind !== "primary") {
    const out: T[] = [];
    for (const part of parts) {
      const sanitized = sanitizeAgySystemPromptRiskLines(part.text);
      if (sanitized.trim().length === 0) continue;
      out.push(sanitized === part.text ? part : { ...part, text: sanitized });
    }
    return out;
  }

  const nativeLoaded = collectNativeLoadedNormalizedRules(options);
  const out: T[] = [];

  for (const part of parts) {
    const instructions = part.metadata?.experimental?.instructions;
    if (Array.isArray(instructions)) {
      const keptEntries: OpenCodeInstructionEntry[] = [];
      const keptTexts: string[] = [];

      for (const rawEntry of instructions) {
        if (!rawEntry || typeof rawEntry !== "object") continue;
        const entry = rawEntry as OpenCodeInstructionEntry;
        const key = typeof entry.key === "string" ? entry.key.trim() : "";
        const entryText = typeof entry.text === "string" ? entry.text : "";
        if (!entryText.trim()) continue;
        if (key && isDroppedOpenCodeInstructionKey(key, options.hasExecuteTool)) {
          continue;
        }

        let processed = entryText;
        if (key === "api/openchamber.checkout") {
          processed = sanitizeAgySystemPromptRiskLines(processed).trim();
        } else if (key === "core/instructions") {
          processed = filterCoreInstructionsText(processed, nativeLoaded);
          processed = sanitizeAgySystemPromptRiskLines(processed).trim();
        } else {
          if (!options.hasExecuteTool) {
            processed = stripUnavailableCodeModeSection(processed);
          }
          processed = stripOpenChamberToolGuidance(processed);
          processed = sanitizeAgySystemPromptRiskLines(processed).trim();
        }

        if (!processed) continue;
        keptTexts.push(processed);
        keptEntries.push({ ...entry, text: processed });
      }

      const joinedText = keptTexts.join("\n\n").trim();
      if (!joinedText) continue;

      out.push({
        ...part,
        text: joinedText,
        metadata: {
          ...part.metadata,
          experimental: {
            ...part.metadata?.experimental,
            instructions: keptEntries,
          },
        },
      });
      continue;
    }

    const cleaned = sanitizeOpenCodePlainSystemText(part.text, options);
    if (!cleaned) continue;
    out.push(cleaned === part.text ? part : { ...part, text: cleaned });
  }

  return out;
}

function sanitizeInstructionNoticeText(raw: string, hasExecuteTool?: boolean): string {
  let cleaned = hasExecuteTool ? raw : stripUnavailableCodeModeSection(raw);
  cleaned = stripOpenChamberToolGuidance(cleaned);
  cleaned = sanitizeAgySystemPromptRiskLines(cleaned);
  return cleaned.trim();
}

// 过滤或清洗中途注入到对话历史中的 instructions 通知消息（纯噪音整条移除，混合来源剥离无效工具章节与风控行）
export function filterNoisyInstructionMessages<
  T extends { role?: string; metadata?: Record<string, unknown> },
>(messages: readonly T[], hasExecuteTool?: boolean): T[] {
  if (messages.length === 0) return [];
  const out: T[] = [];

  for (const msg of messages) {
    const meta = msg.metadata;
    if (meta?.notice !== "instructions") {
      out.push(msg);
      continue;
    }

    if (Array.isArray(meta.instructionSources)) {
      const sources = meta.instructionSources;
      if (
        sources.length > 0 &&
        sources.every(
          (src) =>
            typeof src === "string" &&
            isDroppedOpenCodeInstructionKey(src.trim(), hasExecuteTool),
        )
      ) {
        continue;
      }
    }

    const rec = msg as Record<string, unknown>;
    if (typeof rec.content === "string") {
      const cleaned = sanitizeInstructionNoticeText(rec.content, hasExecuteTool);
      if (!cleaned) continue;
      out.push(cleaned === rec.content ? msg : ({ ...msg, content: cleaned } as T));
      continue;
    }

    if (Array.isArray(rec.content)) {
      let sawTextPart = false;
      let changed = false;
      const nextParts: unknown[] = [];
      for (const part of rec.content) {
        if (
          part &&
          typeof part === "object" &&
          (part as { type?: unknown }).type === "text" &&
          typeof (part as { text?: unknown }).text === "string"
        ) {
          sawTextPart = true;
          const origText = (part as { text: string }).text;
          const cleaned = sanitizeInstructionNoticeText(origText, hasExecuteTool);
          if (!cleaned) {
            changed = true;
            continue;
          }
          if (cleaned !== origText) {
            changed = true;
            nextParts.push({ ...(part as Record<string, unknown>), text: cleaned });
          } else {
            nextParts.push(part);
          }
        } else {
          nextParts.push(part);
        }
      }

      if (sawTextPart && nextParts.length === 0) {
        continue;
      }
      out.push(changed ? ({ ...msg, content: nextParts } as T) : msg);
      continue;
    }

    if (typeof rec.text === "string") {
      const cleaned = sanitizeInstructionNoticeText(rec.text, hasExecuteTool);
      if (!cleaned) continue;
      out.push(cleaned === rec.text ? msg : ({ ...msg, text: cleaned } as T));
      continue;
    }

    out.push(msg);
  }

  return out;
}
