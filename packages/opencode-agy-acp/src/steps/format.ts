import type { AgyStepCounts, AgyStepItem, AgyStepStatus } from "./types.ts";

const MAX_SUMMARY_CHARS = 90;

export function normalizeStepStatus(raw: unknown): AgyStepStatus {
  if (typeof raw !== "string") return "pending";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "done" || normalized === "completed") return "done";
  if (normalized === "in_progress") return "in_progress";
  if (normalized === "skipped") return "skipped";
  if (normalized === "failed") return "failed";
  return "pending";
}

export function parseAgyStepsInput(rawInput: unknown): AgyStepItem[] | null {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return null;
  }
  const rawSteps = (rawInput as { steps?: unknown }).steps;
  if (!Array.isArray(rawSteps)) return null;

  const parsed: AgyStepItem[] = [];
  for (const entry of rawSteps) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawTitle = (entry as { title?: unknown }).title;
    if (typeof rawTitle !== "string") continue;
    const title = rawTitle.trim();
    if (!title) continue;
    const status = normalizeStepStatus((entry as { status?: unknown }).status);
    parsed.push({ title, status });
  }

  return parsed.length > 0 ? parsed : null;
}

export function computeStepCounts(steps: readonly AgyStepItem[]): AgyStepCounts {
  let done = 0;
  let inProgress = 0;
  let pending = 0;
  let skipped = 0;
  let failed = 0;

  for (const step of steps) {
    switch (step.status) {
      case "done":
        done += 1;
        break;
      case "in_progress":
        inProgress += 1;
        break;
      case "skipped":
        skipped += 1;
        break;
      case "failed":
        failed += 1;
        break;
      case "pending":
        pending += 1;
        break;
    }
  }

  return {
    total: steps.length,
    done,
    inProgress,
    pending,
    skipped,
    failed,
  };
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1)}…`;
}

export function formatStepSummary(steps: readonly AgyStepItem[]): string {
  const counts = computeStepCounts(steps);
  if (counts.total === 0) return "0/0 done";

  const base = `${counts.done}/${counts.total} done`;
  const active = steps.find((step) => step.status === "in_progress");
  if (active) {
    return truncateText(`${base} · ${active.title}`, MAX_SUMMARY_CHARS);
  }
  if (counts.failed > 0) {
    return truncateText(`${base} · ${counts.failed} failed`, MAX_SUMMARY_CHARS);
  }
  if (counts.done === counts.total) {
    return base;
  }
  const nextPending = steps.find((step) => step.status === "pending");
  if (nextPending) {
    return truncateText(`${base} · ${nextPending.title}`, MAX_SUMMARY_CHARS);
  }
  if (counts.skipped > 0) {
    return truncateText(`${base} · ${counts.skipped} skipped`, MAX_SUMMARY_CHARS);
  }
  return base;
}

function escapeInlineMarkdown(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}

export function formatStepsMarkdown(steps: readonly AgyStepItem[]): string {
  const counts = computeStepCounts(steps);
  const overviewParts = [`**${counts.done}/${counts.total} done**`];
  if (counts.inProgress > 0) overviewParts.push(`${counts.inProgress} in progress`);
  if (counts.pending > 0) overviewParts.push(`${counts.pending} pending`);
  if (counts.skipped > 0) overviewParts.push(`${counts.skipped} skipped`);
  if (counts.failed > 0) overviewParts.push(`${counts.failed} failed`);

  const lines = [overviewParts.join(" · "), ""];
  for (const step of steps) {
    const title = escapeInlineMarkdown(step.title);
    switch (step.status) {
      case "done":
        lines.push(`- [x] ${title}`);
        break;
      case "in_progress":
        lines.push(`- [ ] **${title}** \`in progress\``);
        break;
      case "pending":
        lines.push(`- [ ] ${title}`);
        break;
      case "skipped":
        lines.push(`- [ ] ~~${title}~~ \`skipped\``);
        break;
      case "failed":
        lines.push(`- [ ] **${title}** \`failed\``);
        break;
    }
  }

  return lines.join("\n");
}
