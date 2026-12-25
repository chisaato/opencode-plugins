import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgyAccountStore,
  buildAgyAccountEnv,
  buildLoginCommand,
  buildToolHomeEnv,
  DEFAULT_ACCOUNT_ID,
  fetchAccountQuota,
  formatAuthRequiredError,
  getTokenFilePath,
  inspectAccountStatus,
  isAuthRequiredError,
  maybeRefreshActiveAccountQuota,
  parseAgyUsageOutput,
  resolveOpenCodeConfigDir,
  resolveStorageDir,
} from "../src/accounts/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("accounts env, config & inspect", () => {
  it("resolves OpenCode config dir and storageDir (relative, ~, absolute, default)", () => {
    expect(resolveOpenCodeConfigDir({ HOME: "/real/home" }, "linux")).toBe("/real/home/.config/opencode");
    expect(
      resolveOpenCodeConfigDir({ HOME: "/real/home", XDG_CONFIG_HOME: "/xdg/cfg" }, "linux"),
    ).toBe("/xdg/cfg/opencode");
    expect(
      resolveOpenCodeConfigDir({ HOME: "/real/home", OPENCODE_CONFIG_DIR: "~/my-oc" }, "linux"),
    ).toBe("/real/home/my-oc");

    expect(resolveStorageDir(undefined, { HOME: "/real/home" }, "linux")).toBe(
      "/real/home/.local/share/opencode-agy-acp",
    );
    expect(resolveStorageDir("opencode-agy-acp", { XDG_DATA_HOME: "/data", OPENCODE_CONFIG_DIR: "/sync" }, "linux"))
      .toBe("/data/opencode-agy-acp");
    expect(resolveStorageDir(undefined, { LOCALAPPDATA: "C:\\Local" }, "win32"))
      .toBe("C:\\Local\\opencode-agy-acp");
    expect(resolveStorageDir("agy-accounts", { HOME: "/real/home" }, "linux")).toBe(
      "/real/home/.config/opencode/agy-accounts",
    );
    expect(resolveStorageDir("~/custom-agy", { HOME: "/real/home" }, "linux")).toBe(
      "/real/home/custom-agy",
    );
    expect(resolveStorageDir("/data/agy-accounts", { HOME: "/real/home" }, "linux")).toBe(
      "/data/agy-accounts",
    );
  });

  it("only backfills tool homes that actually exist on disk and supports customEnv + opt-out", () => {
    const baseEnv: NodeJS.ProcessEnv = {
      HOME: "/real/home",
      XDG_CONFIG_HOME: "/real/cfg",
      RUSTUP_HOME: "/custom/rustup",
    };

    const onlyCargo = buildToolHomeEnv(baseEnv, "linux", {
      exists: (p) => p === "/real/home/.cargo",
    });
    expect(onlyCargo).toEqual({ CARGO_HOME: "/real/home/.cargo" });
    expect(onlyCargo.VOLTA_HOME).toBeUndefined();
    expect(onlyCargo.MISE_CONFIG_DIR).toBeUndefined();

    const noneDetected = buildToolHomeEnv(baseEnv, "linux", {
      exists: () => true,
      autoDetectExistingToolHomes: false,
    });
    expect(noneDetected).toEqual({});

    const isolatedEnv = buildAgyAccountEnv(
      { isDefault: false, home: "/isolated/acct-1" },
      baseEnv,
      "linux",
      {
        exists: (p) => p === "/real/home/.cargo",
        customEnv: {
          MY_TOOL_HOME: "~/.mytool",
          OTHER_DIR: "${REAL_HOME}/other",
        },
      },
    );
    expect(isolatedEnv.HOME).toBe("/isolated/acct-1");
    expect(isolatedEnv.SSH_CONNECTION).toBe("127.0.0.1 0 127.0.0.1 0");
    expect(isolatedEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
    expect(isolatedEnv.CARGO_HOME).toBe("/real/home/.cargo");
    expect(isolatedEnv.RUSTUP_HOME).toBe("/custom/rustup");
    expect(isolatedEnv.VOLTA_HOME).toBeUndefined();
    expect(isolatedEnv.MY_TOOL_HOME).toBe("/real/home/.mytool");
    expect(isolatedEnv.OTHER_DIR).toBe("/real/home/other");

    const defaultEnv = buildAgyAccountEnv(
      { isDefault: true, home: "/real/home" },
      baseEnv,
      "linux",
    );
    expect(defaultEnv.HOME).toBe("/real/home");
    expect(defaultEnv.SSH_CONNECTION).toBeUndefined();
    expect(defaultEnv.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
  });

  it("builds copyable shell login commands safely", () => {
    expect(buildLoginCommand({ isDefault: true, home: "/real/home" })).toBe("agy acp --login");
    expect(buildLoginCommand({ isDefault: false, home: "/tmp/my acct" })).toBe(
      `HOME='/tmp/my acct' SSH_CONNECTION="127.0.0.1 0 127.0.0.1 0" agy acp --login`,
    );
  });

  it("inspects token files as signed_in, expired, unauthenticated, or system_keyring", () => {
    const dir = makeTempDir("agy-inspect-");
    const homeMissing = path.join(dir, "missing");
    expect(inspectAccountStatus({ isDefault: false, home: homeMissing }).status).toBe(
      "unauthenticated",
    );
    expect(inspectAccountStatus({ isDefault: true, home: homeMissing }).status).toBe(
      "system_keyring",
    );

    const homeSignedIn = path.join(dir, "signed");
    const tokenSigned = getTokenFilePath(homeSignedIn);
    mkdirSync(path.dirname(tokenSigned), { recursive: true });
    writeFileSync(
      tokenSigned,
      JSON.stringify({
        id_token_email: "work@example.com",
        token: {
          access_token: "ya29.test",
          refresh_token: "1//refresh",
          expiry: new Date(Date.now() + 3600_000).toISOString(),
        },
      }),
    );
    expect(inspectAccountStatus({ isDefault: false, home: homeSignedIn })).toMatchObject({
      status: "signed_in",
      email: "work@example.com",
    });

    const homeExpired = path.join(dir, "expired");
    const tokenExpired = getTokenFilePath(homeExpired);
    mkdirSync(path.dirname(tokenExpired), { recursive: true });
    writeFileSync(
      tokenExpired,
      JSON.stringify({
        id_token_email: "old@example.com",
        token: {
          access_token: "ya29.old",
          expiry: new Date(Date.now() - 60_000).toISOString(),
        },
      }),
    );
    expect(inspectAccountStatus({ isDefault: false, home: homeExpired }, Date.now())).toMatchObject({
      status: "expired",
      email: "old@example.com",
    });
  });

  it("detects and formats Authentication required errors with terminal login instructions", () => {
    expect(isAuthRequiredError({ code: -32000 })).toBe(true);
    expect(isAuthRequiredError(new Error("Authentication required"))).toBe(true);
    expect(isAuthRequiredError(new Error("Other error"))).toBe(false);

    const message = formatAuthRequiredError(
      {
        id: "work-1234",
        label: "Work",
        isDefault: false,
        home: "/tmp/work-home",
        loginCommand: `HOME=/tmp/work-home SSH_CONNECTION="127.0.0.1 0 127.0.0.1 0" agy acp --login`,
      },
      "Authentication required",
    );
    expect(message).toContain("Work");
    expect(message).toContain("/tmp/work-home");
    expect(message).toContain("agy acp --login");
  });
});

describe("AgyAccountStore", () => {
  it("supports creating, listing, updating, switching, and removing accounts", () => {
    const stateDir = makeTempDir("agy-store-");
    const realHome = makeTempDir("agy-real-home-");
    const store = new AgyAccountStore({
      stateDir,
      baseEnv: { HOME: realHome },
      platform: "linux",
    });

    expect(store.getActiveAccount().id).toBe(DEFAULT_ACCOUNT_ID);
    const created = store.createAccount({ label: "Work" });
    expect(created.home.startsWith(store.accountsDir)).toBe(true);

    const switched = store.setActiveAccount("work");
    expect(switched.id).toBe(created.id);
    expect(switched.active).toBe(true);
    expect(store.getActiveAccount().id).toBe(created.id);

    const customHome = path.join(stateDir, "custom-home");
    const updated = store.updateAccount(created.id, { label: "Work Pro", home: customHome });
    expect(updated.label).toBe("Work Pro");
    expect(updated.home).toBe(customHome);

    const removed = store.removeAccount(created.id);
    expect(removed.removedId).toBe(created.id);
    expect(removed.activeAccountId).toBe(DEFAULT_ACCOUNT_ID);
    expect(store.getActiveAccount().id).toBe(DEFAULT_ACCOUNT_ID);
  });

  it("persists relative/absolute storageDir and custom env in OpenCode config dir", () => {
    const root = makeTempDir("agy-cfg-root-");
    const realHome = path.join(root, "home");
    const ocConfigDir = path.join(root, "opencode-cfg");
    const absStorage = path.join(root, "abs-storage");
    mkdirSync(realHome, { recursive: true });
    mkdirSync(ocConfigDir, { recursive: true });

    const store = new AgyAccountStore({
      baseEnv: { HOME: realHome, OPENCODE_CONFIG_DIR: ocConfigDir },
      platform: "linux",
      exists: () => false,
    });

    const initialCfg = store.getConfig();
    expect(initialCfg.resolvedStorageDir).toBe(path.join(realHome, ".local", "share", "opencode-agy-acp"));

    const relUpdated = store.updateConfig({
      storageDir: "agy-accounts",
      autoDetectExistingToolHomes: false,
      env: { CUSTOM_FOO: "~/foo" },
    });
    expect(relUpdated.resolvedStorageDir).toBe(path.join(ocConfigDir, "agy-accounts"));
    expect(store.stateFilePath).toBe(path.join(ocConfigDir, "agy-accounts", "accounts.json"));

    const acct = store.createAccount({ label: "RelAcct" });
    expect(acct.home.startsWith(path.join(ocConfigDir, "agy-accounts", "accounts"))).toBe(true);
    const resolved = store.resolveAccount(acct.id);
    expect(resolved.env.CUSTOM_FOO).toBe(path.join(realHome, "foo"));
    expect(resolved.env.CARGO_HOME).toBeUndefined();

    const absUpdated = store.updateConfig({ storageDir: absStorage });
    expect(absUpdated.resolvedStorageDir).toBe(absStorage);
    expect(store.stateFilePath).toBe(path.join(absStorage, "accounts.json"));
    expect(store.updateConfig({ storageDir: "" }).resolvedStorageDir).toBe(initialCfg.resolvedStorageDir);
  });

  it("imports existing token JSON or file path into isolated accounts and rejects default account", () => {
    const stateDir = makeTempDir("agy-import-");
    const realHome = makeTempDir("agy-import-home-");
    const store = new AgyAccountStore({
      stateDir,
      baseEnv: { HOME: realHome },
      platform: "linux",
    });

    const createdFromToken = store.createAccount({
      label: "TokenCreated",
      tokenImport: {
        tokenJson: JSON.stringify({
          id_token_email: "imported@example.com",
          token: {
            access_token: "ya29.imported",
            refresh_token: "1//imported",
            expiry: new Date(Date.now() + 3600_000).toISOString(),
          },
        }),
      },
    });
    expect(createdFromToken.status).toBe("signed_in");
    expect(createdFromToken.email).toBe("imported@example.com");

    const sourceFile = path.join(realHome, "external-token.json");
    writeFileSync(
      sourceFile,
      JSON.stringify({
        email: "flat@example.com",
        access_token: "ya29.flat",
        refresh_token: "1//flat",
      }),
    );

    const blank = store.createAccount({ label: "Blank" });
    expect(blank.status).toBe("unauthenticated");

    const imported = store.importAccountToken(blank.id, {
      sourcePath: "~/external-token.json",
    });
    expect(imported.status).toBe("signed_in");
    expect(imported.email).toBe("flat@example.com");

    expect(() =>
      store.importAccountToken(DEFAULT_ACCOUNT_ID, {
        tokenJson: JSON.stringify({ token: { access_token: "x" } }),
      }),
    ).toThrow(/默认/);
  });

  it("parses, caches, preserves on failure, and throttles active-session quota sync", async () => {
    const stateDir = makeTempDir("agy-quota-");
    const realHome = makeTempDir("agy-quota-home-");
    const store = new AgyAccountStore({
      stateDir,
      baseEnv: { HOME: realHome },
      platform: "linux",
    });

    const acct = store.createAccount({
      label: "QuotaAcct",
      tokenImport: {
        tokenJson: JSON.stringify({
          id_token_email: "quota@example.com",
          token: { access_token: "ya29.q", refresh_token: "1//q" },
        }),
      },
    });

    const sampleStdout = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 0.92,
                  reset_time: "2026-12-10T10:00:00Z",
                },
                {
                  id: "gemini-weekly",
                  name: "Weekly Limit Remaining",
                  window: "weekly",
                  remaining_fraction: 0.74,
                  reset_time: "2026-12-14T16:49:00Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
              ],
            },
          ],
        },
      },
    });

    const directParsed = parseAgyUsageOutput(sampleStdout, acct.id, "manual", 1_000);
    expect(directParsed.groups).toHaveLength(2);
    expect(directParsed.groups[1]!.buckets[0]!.resetTime).toBeUndefined();

    store.recordQuotaTier(acct.id, "Google AI Ultra");

    let runCount = 0;
    const fetched = await fetchAccountQuota(store, acct.id, {
      nowMs: 10_000,
      execCommand: async () => {
        runCount += 1;
        return { stdout: sampleStdout, stderr: "" };
      },
    });
    expect(runCount).toBe(1);
    expect(fetched.tier).toBe("Google AI Ultra");
    expect(fetched.groups[0]!.buckets[0]!.remainingFraction).toBe(0.92);

    // Within cooldown: should NOT spawn runner again
    const throttled = await maybeRefreshActiveAccountQuota(store, acct.id, {
      nowMs: 20_000,
      cooldownMs: 60_000,
      execCommand: async () => {
        runCount += 1;
        return { stdout: sampleStdout, stderr: "" };
      },
    });
    expect(runCount).toBe(1);
    expect(throttled?.fetchedAt).toBe(10_000);

    // On failure: preserves previous valid groups while recording lastError
    await expect(
      fetchAccountQuota(store, acct.id, {
        nowMs: 30_000,
        execCommand: async () => {
          throw new Error("network timeout");
        },
      }),
    ).rejects.toThrow("network timeout");

    const listed = store.listAccounts().find((item) => item.id === acct.id);
    expect(listed?.quota?.groups).toHaveLength(2);
    expect(listed?.quota?.lastError).toBe("network timeout");
    expect(listed?.quota?.lastErrorAt).toBe(30_000);
  });
});
