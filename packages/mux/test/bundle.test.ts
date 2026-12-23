import { execFileSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

it("Node ESM 包只导入 node:*，可在不加载 OpenCode SDK 的情况下注册工具", () => {
  const cwd = fileURLToPath(new URL("..", import.meta.url))
  const bundle = execFileSync("bun", ["build", "./src/index.ts", "--target=node", "--format=esm"], { cwd, encoding: "utf8" })
  const importedFiles = JSON.parse(execFileSync("bun", ["--eval", `
import { readFileSync } from "node:fs";
const source = readFileSync(0, "utf8");
const imports = new Bun.Transpiler({ loader: "js" }).scanImports(source);
console.log(JSON.stringify(imports.map(({ path }) => path)));`], {
    cwd,
    encoding: "utf8",
    input: bundle,
  })) as string[]
  expect(importedFiles.length).toBeGreaterThan(0)
  expect(importedFiles.every((fileName) => fileName.startsWith("node:"))).toBe(true)
  expect(bundle).not.toContain("@opencode/plugin")

  const toolNames = execFileSync(process.execPath, ["--input-type=module", "--eval", `
import { readFileSync } from "node:fs";
const source = readFileSync(0);
const { default: plugin } = await import("data:text/javascript;base64," + source.toString("base64"));
const registered = [];
await plugin.setup({ tool: { transform: (apply) => apply({
  list: () => registered,
  add: (tool) => registered.push(tool),
}) } });
console.log(JSON.stringify(registered.map(({ name }) => name)));`], {
    cwd,
    encoding: "utf8",
    input: bundle,
  })
  expect(JSON.parse(toolNames)).toEqual([
    "mux_run_build", "mux_service", "mux_restart", "mux_logs", "mux_input", "mux_remove", "mux_list", "mux_panes", "mux_adopt", "mux_clean_history",
  ])
})

it("所有静态 JSON 导入使用 Node.js ESM 默认导入与 with { type: 'json' }", () => {
  const cwd = fileURLToPath(new URL("..", import.meta.url))
  const srcDir = join(cwd, "src")
  const jsonImportRe = /^\s*import\s+(.+?)\s+from\s+["']([^"']+\.json)["'](.*)$/gm
  for (const file of readdirSync(srcDir)) {
    if (!file.endsWith(".ts")) continue
    const content = readFileSync(join(srcDir, file), "utf8")
    for (const match of content.matchAll(jsonImportRe)) {
      const [, spec, , trailing] = match
      expect(spec, `${file}: 禁止对 JSON 使用命名或命名空间导入`).toMatch(/^[A-Za-z_$][A-Za-z0-9_$]*$/)
      expect(trailing, `${file}: JSON 导入必须带 with { type: "json" }`).toMatch(/\bwith\s*\{\s*type\s*:\s*["']json["']\s*\}/)
    }
  }

  const version = execFileSync(process.execPath, ["--input-type=module", "--eval", `
import pkg from "./package.json" with { type: "json" };
console.log(pkg.version);`], { cwd, encoding: "utf8" }).trim()
  expect(version).toMatch(/^\d+\.\d+\.\d+/)
})
