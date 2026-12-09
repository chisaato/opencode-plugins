export function injectStyle(id: string, css: string): void {
  if (document.querySelector(`style[data-mux-style="${id}"]`)) return
  const style = document.createElement("style")
  style.dataset.muxStyle = id
  style.textContent = css
  document.head.append(style)
}

/** 共享基础样式：完全基于 OpenChamber 宿主主题变量，确保明暗主题与工作状态侧栏融为一体。 */
export const MUX_SHARED_CSS = `
:root {
  color-scheme: light dark;
  --mux-type-section: calc(15rem / 14);
  --mux-type-body: 1rem;
  --mux-type-label: calc(13.5rem / 14);
  --mux-type-meta: calc(12.5rem / 14);
  --mux-type-micro: calc(12rem / 14);
}

html, body {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--oc-fg, var(--surface-foreground, inherit));
  font-family: var(--oc-font, var(--font-sans, sans-serif));
  overflow-x: hidden;
}

body {
  font-size: 1rem;
  line-height: 1.5;
}

*, *::before, *::after {
  box-sizing: border-box;
}

[hidden] {
  display: none !important;
}

/* 宿主将 <html> font-size 设为 14px，用 :root .oc-sdk-* 覆写 SDK 按 16px 编写的 rem 字号 */
:root .oc-sdk,
:root .oc-sdk-input,
:root .oc-sdk-check-label,
:root .oc-sdk-btn {
  font-size: var(--mux-type-body);
}

:root .oc-sdk-field-label,
:root .oc-sdk-btn[data-size="sm"],
:root .oc-sdk-trigger,
:root .oc-sdk-tab,
:root .oc-sdk-option,
:root .oc-sdk-banner-title,
:root .oc-sdk-empty-title,
:root .oc-sdk-empty-body,
:root .oc-sdk-spinner,
:root .oc-sdk-list-empty {
  font-size: var(--mux-type-label);
}

:root .oc-sdk-field-note,
:root .oc-sdk-check-desc,
:root .oc-sdk-banner-body,
:root .oc-sdk-btn[data-size="xs"],
:root .oc-sdk-option-hint,
:root .oc-sdk-tab-count,
:root .oc-sdk-row-lead,
:root .oc-sdk-row-sub,
:root .oc-sdk-row-meta,
:root .oc-sdk-separator,
:root .oc-sdk-progress-label {
  font-size: var(--mux-type-meta);
}

:root .oc-sdk-badge {
  font-size: var(--mux-type-micro);
  line-height: 1.35;
  padding: calc(2rem / 14) calc(7rem / 14);
}

@media (pointer: coarse) {
  :root .oc-sdk-input,
  :root .oc-sdk-popup-search .oc-sdk-input {
    font-size: max(16px, 1rem);
  }
}

.mux-mono {
  font-family: var(--oc-mono, var(--font-mono, monospace));
}

.mux-num {
  font-variant-numeric: tabular-nums;
}

.mux-dot {
  position: relative;
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 9999px;
  flex: 0 0 auto;
  background: var(--oc-muted, var(--surface-muted-foreground, #888));
}

.mux-dot[data-status="running"] {
  background: var(--oc-info, var(--status-info, #3b82f6));
}

.mux-dot[data-status="running"]::after {
  content: "";
  position: absolute;
  inset: -3px;
  border-radius: 9999px;
  border: 1.5px solid var(--oc-info, var(--status-info, #3b82f6));
  opacity: 0.55;
  animation: mux-pulse 1.8s cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.mux-dot[data-status="succeeded"] {
  background: var(--oc-success, var(--status-success, #22c55e));
}

.mux-dot[data-status="failed"] {
  background: var(--oc-error, var(--status-error, #ef4444));
}

.mux-dot[data-status="stopped"] {
  background: var(--oc-warning, var(--status-warning, #f59e0b));
}

.mux-dot[data-status="gone"] {
  background: color-mix(in srgb, var(--oc-muted, var(--surface-muted-foreground, #888)) 60%, transparent);
}

@keyframes mux-pulse {
  0% { transform: scale(0.85); opacity: 0.7; }
  70% { transform: scale(1.65); opacity: 0; }
  100% { transform: scale(1.65); opacity: 0; }
}

.mux-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: calc(2rem / 14) calc(7rem / 14);
  border-radius: 9999px;
  font-size: var(--mux-type-micro);
  font-weight: 500;
  line-height: 1.35;
  white-space: nowrap;
  background: color-mix(in srgb, var(--oc-fg, var(--surface-foreground, currentColor)) 7%, transparent);
  color: var(--oc-muted, var(--surface-muted-foreground, inherit));
}

.mux-pill[data-tone="info"] {
  color: var(--oc-info-text, var(--info-text, var(--oc-info, var(--status-info, inherit))));
  background: color-mix(in srgb, var(--oc-info, var(--status-info, #3b82f6)) 14%, transparent);
}

.mux-pill[data-tone="success"] {
  color: var(--oc-success-text, var(--success-text, var(--oc-success, var(--status-success, inherit))));
  background: color-mix(in srgb, var(--oc-success, var(--status-success, #22c55e)) 14%, transparent);
}

.mux-pill[data-tone="warning"] {
  color: var(--oc-warning-text, var(--warning-text, var(--oc-warning, var(--status-warning, inherit))));
  background: color-mix(in srgb, var(--oc-warning, var(--status-warning, #f59e0b)) 14%, transparent);
}

.mux-pill[data-tone="error"] {
  color: var(--oc-error-text, var(--error-text, var(--oc-error, var(--status-error, inherit))));
  background: color-mix(in srgb, var(--oc-error, var(--status-error, #ef4444)) 15%, transparent);
}

.mux-pill[data-tone="primary"] {
  color: var(--oc-primary-text, var(--primary-text, var(--oc-primary, var(--primary, inherit))));
  background: color-mix(in srgb, var(--oc-primary, var(--primary, #3b82f6)) 14%, transparent);
}

.mux-segmented {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: max(0px, calc(var(--oc-radius, var(--radius, 9px)) - 1px));
  background: color-mix(in srgb, var(--oc-fg, var(--surface-foreground, currentColor)) 5%, transparent);
  border: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, currentColor)) 55%, transparent);
  gap: 2px;
}

.mux-seg-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--oc-muted, var(--surface-muted-foreground, inherit));
  font: inherit;
  font-size: var(--mux-type-label);
  font-weight: 500;
  line-height: 1.35;
  min-height: calc(26rem / 14);
  padding: calc(3rem / 14) calc(9rem / 14);
  border-radius: max(0px, calc(var(--oc-radius, var(--radius, 9px)) - 3px));
  cursor: pointer;
  white-space: nowrap;
  transition: background 140ms ease, color 140ms ease, box-shadow 140ms ease;
}

.mux-seg-btn:hover {
  color: var(--oc-fg, var(--surface-foreground, inherit));
}

.mux-seg-btn:focus-visible {
  outline: 2px solid var(--oc-focus, var(--interactive-focus-ring, var(--oc-primary, var(--primary, #3b82f6))));
  outline-offset: 1px;
}

.mux-seg-btn[aria-pressed="true"] {
  background: var(--oc-elevated, var(--surface-elevated, var(--oc-bg, var(--surface-background, transparent))));
  color: var(--oc-elevated-fg, var(--surface-elevated-foreground, var(--oc-fg, var(--surface-foreground, inherit))));
  box-shadow: 0 1px 2px rgb(0 0 0 / 0.12);
}

@media (pointer: coarse) {
  .mux-seg-btn {
    min-height: calc(34rem / 14);
    padding: calc(5rem / 14) calc(12rem / 14);
  }
}

/* 终端日志视口 */
.mux-log-box {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 180px;
  flex: 1 1 auto;
  border-radius: max(0px, calc(var(--oc-radius, var(--radius, 9px)) - 2px));
  border: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, currentColor)) 65%, transparent);
  background: color-mix(in srgb, var(--oc-fg, var(--surface-foreground, #000)) 4%, var(--oc-elevated, var(--surface-elevated, var(--oc-bg, var(--surface-background, transparent)))));
  overflow: hidden;
}

:root[data-oc-theme="dark"] .mux-log-box {
  background: color-mix(in srgb, #000 32%, var(--oc-bg, var(--surface-background, #111)));
}

.mux-log-box--compact {
  min-height: 92px;
  max-height: 148px;
}

.mux-log-box[data-error="true"] {
  border-color: color-mix(in srgb, var(--oc-error, var(--status-error, #ef4444)) 40%, transparent);
}

.mux-log-scroll {
  flex: 1 1 auto;
  overflow: auto;
  padding: 8px 10px 32px;
  min-height: 0;
}

.mux-log-pre {
  margin: 0;
  font-family: var(--oc-mono, var(--font-mono, monospace));
  font-size: var(--mux-type-micro);
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-wrap: anywhere;
  color: var(--oc-fg, var(--surface-foreground, inherit));
  user-select: text;
}

.mux-log-empty {
  padding: 10px 2px;
  font-size: var(--mux-type-micro);
  color: var(--oc-muted, var(--surface-muted-foreground, inherit));
  text-align: center;
}

.mux-log-jump {
  position: absolute;
  right: 10px;
  bottom: 8px;
  appearance: none;
  border: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, currentColor)) 80%, transparent);
  background: var(--oc-elevated, var(--surface-elevated, var(--oc-bg, var(--surface-background, #222))));
  color: var(--oc-primary-text, var(--primary-text, var(--oc-fg, var(--surface-foreground, inherit))));
  font: inherit;
  font-size: var(--mux-type-micro);
  font-weight: 500;
  padding: 3px 9px;
  border-radius: 9999px;
  cursor: pointer;
  box-shadow: 0 2px 8px rgb(0 0 0 / 0.18);
  transition: transform 120ms ease, background 120ms ease;
}

.mux-log-jump:hover {
  transform: translateY(-1px);
  background: var(--oc-hover, var(--interactive-hover, var(--oc-elevated, var(--surface-elevated, #333))));
}

.mux-log-jump:focus-visible {
  outline: 2px solid var(--oc-focus, var(--interactive-focus-ring, var(--oc-primary, var(--primary, #3b82f6))));
  outline-offset: 1px;
}
`
