export function injectStyle(id: string, css: string): void {
  if (document.querySelector(`style[data-agy-style="${id}"]`)) return;
  const style = document.createElement("style");
  style.dataset.agyStyle = id;
  style.textContent = css;
  document.head.append(style);
}

export const AGY_SHARED_CSS = `
:root {
  color-scheme: light dark;
  --agy-type-page-title: calc(17rem / 14);
  --agy-type-section: calc(15rem / 14);
  --agy-type-body: 1rem;
  --agy-type-label: calc(13.5rem / 14);
  --agy-type-meta: calc(12.5rem / 14);
  --agy-type-micro: calc(12rem / 14);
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

:root .oc-sdk,
:root .oc-sdk-input,
:root .oc-sdk-check-label,
:root .oc-sdk-btn {
  font-size: var(--agy-type-body);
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
  font-size: var(--agy-type-label);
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
  font-size: var(--agy-type-meta);
}

:root .oc-sdk-badge {
  font-size: var(--agy-type-micro);
  line-height: 1.35;
  padding: calc(2rem / 14) calc(7rem / 14);
}

:root .oc-sdk-field {
  gap: calc(6rem / 14);
}

@media (pointer: coarse) {
  :root .oc-sdk-input,
  :root .oc-sdk-popup-search .oc-sdk-input {
    font-size: max(16px, 1rem);
  }
}

.agy-mono {
  font-family: var(--oc-mono, var(--font-mono, monospace));
}

.agy-muted {
  color: var(--oc-muted, var(--surface-muted-foreground, #71717a));
}

.agy-cmd-box {
  max-width: 100%;
  padding: 6px 8px;
  border-radius: max(0px, calc(var(--oc-radius, var(--radius, 9px)) - 3px));
  border: 1px solid color-mix(in srgb, var(--oc-border, var(--interactive-border, rgb(128 128 128 / 0.25))) 55%, transparent);
  background: color-mix(in srgb, var(--oc-bg, var(--surface-background, transparent)) 78%, transparent);
  font-family: var(--oc-mono, var(--font-mono, monospace));
  font-size: var(--agy-type-micro);
  line-height: 1.5;
  overflow-x: auto;
  white-space: pre;
  user-select: all;
}
`;
