import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { MAX_LOG_TAIL_BYTES, readLogTail } from "../src/logs"

describe("bounded explicit log file tails", () => {
  let dir: string
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "mux-tail-")) })
  afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

  it("reads at most 64 KiB, limits lines and reopens after rotation/truncation", async () => {
    const path = join(dir, "output.log")
    await writeFile(path, "x".repeat(MAX_LOG_TAIL_BYTES * 2) + "\none\ntwo\n三\n")
    expect(await readLogTail(path, 2)).toBe("two\n三")
    expect(Buffer.byteLength(await readLogTail(path, 100_000))).toBeLessThanOrEqual(MAX_LOG_TAIL_BYTES)
    expect(await readLogTail(path, 0)).toBe("")
    await writeFile(path, "truncated\n")
    expect(await readLogTail(path)).toBe("truncated")
    await rm(path)
    await writeFile(path, "rotated\n")
    expect(await readLogTail(path)).toBe("rotated")
  })

  it("refuses missing files, directories and symbolic links", async () => {
    const path = join(dir, "missing")
    await expect(readLogTail(path)).rejects.toThrow()
    await mkdir(path)
    await expect(readLogTail(path)).rejects.toThrow("Not a regular log file")
    if (process.platform !== "win32") {
      const link = join(dir, "link")
      await symlink(path, link)
      await expect(readLogTail(link)).rejects.toThrow("Not a regular log file")
    }
  })

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("reports permission errors rather than reading inaccessible files", async () => {
    const path = join(dir, "private")
    await writeFile(path, "private")
    await chmod(path, 0)
    await expect(readLogTail(path)).rejects.toMatchObject({ code: "EACCES" })
  })
})
