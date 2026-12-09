import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const flags = process.argv.slice(2).filter((arg) => arg !== "--");
if (flags.some((flag) => flag !== "--service-only")) {
  throw new Error("Usage: bun scripts/build.ts [--service-only]");
}

interface Entry {
  source: string;
  output: string;
  target: "node" | "browser";
}

const entries: Entry[] = [
  { source: "service/main.ts", output: "service/main.js", target: "node" },
];
if (!flags.includes("--service-only")) {
  entries.push(
    { source: "panel/main.ts", output: "panel/main.js", target: "browser" },
    { source: "page/main.ts", output: "page/main.js", target: "browser" },
    { source: "status/main.ts", output: "status/main.js", target: "browser" },
  );
}

for (const { source, output, target } of entries) {
  const entry = resolve(root, source);
  if (!(await stat(entry)).isFile()) {
    throw new Error(`Expected a file: ${source}`);
  }
  const isNode = target === "node";
  const result = await Bun.build({
    entrypoints: [entry],
    target,
    format: isNode ? "esm" : "iife",
    minify: !isNode,
    external: isNode ? ["node:*"] : [],
    throw: false,
  });
  if (!result.success || !result.outputs[0]) {
    throw new Error(`Failed to build ${source}\n${result.logs.join("\n")}`);
  }
  const outfile = resolve(root, output);
  await mkdir(dirname(outfile), { recursive: true });
  await writeFile(outfile, await result.outputs[0].text());
  console.log(`Built ${source} -> ${output}`);
}
