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
}

html, body {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--oc-fg, var(--surface-foreground, inherit));
  font-family: var(--oc-font, var(--font-sans, sans-serif));
  font-size: 0.875rem;
  line-height: 1.45;
  overflow-x: hidden;
}

*, *::before, *::after {
  box-sizing: border-box;
}

[hidden] {
  display: none !important;
}

.agy-mono {
  font-family: var(--oc-mono, var(--font-mono, monospace));
}

.agy-muted {
  color: var(--oc-muted, inherit);
}

.agy-cmd-box {
  padding: 6px 8px;
  border-radius: calc(var(--oc-radius, 9px) - 3px);
  border: 1px solid color-mix(in srgb, var(--oc-border, currentColor) 55%, transparent);
  background: color-mix(in srgb, var(--oc-bg, transparent) 78%, transparent);
  font-family: var(--oc-mono, var(--font-mono, monospace));
  font-size: 0.72rem;
  line-height: 1.4;
  word-break: break-all;
  user-select: all;
}
`;
