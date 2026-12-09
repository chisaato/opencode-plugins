import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgyAccountStore,
  AgyCredentialSync,
  DEFAULT_ACCOUNT_ID,
  formatAgyCredentialLabel,
  readAgyCredentialAccountId,
  type AgyCredentialActivateLike,
  type AgyCredentialValueLike,
  type AgyIntegrationConnectionLike,
  type AgyIntegrationSyncClientLike,
} from "../src/accounts/index.ts";

interface FakeStoredCred {
  id: string;
  label: string;
  active: boolean;
  value: AgyCredentialValueLike;
}

class FakeIntegrationHarness {
  creds: FakeStoredCred[] = [];
  calls: string[] = [];
  private attempts = new Map<string, { accountId: string; label: string }>();
  private seq = 0;

  integration: AgyIntegrationSyncClientLike = {
    get: async () => {
      this.calls.push("integration.get");
      return {
        data: {
          connections: this.creds.map((c) => ({
            type: "credential",
            id: c.id,
            label: c.label,
            method: "oauth",
          })),
        },
      };
    },
    oauth: {
      connect: async (input) => {
        const accountId = String(input.answer?.account ?? DEFAULT_ACCOUNT_ID);
        this.calls.push(`oauth.connect:${accountId}`);
        const attemptID = `att_${++this.seq}`;
        this.attempts.set(attemptID, { accountId, label: input.label ?? accountId });
        return { data: { attemptID } };
      },
      complete: async (input) => {
        const att = this.attempts.get(input.attemptID);
        if (!att) throw new Error("Unknown attempt");
        this.calls.push(`oauth.complete:${att.accountId}`);
        for (const c of this.creds) c.active = false;
        this.creds.push({
          id: `cred_${++this.seq}`,
          label: att.label,
          active: true,
          value: {
            type: "oauth",
            methodID: "agy-cli",
            access: att.accountId,
            refresh: att.accountId,
            expires: 0,
            metadata: { accountId: att.accountId, label: att.label },
          },
        });
      },
    },
    connection: {
      active: async () => {
        const active = this.creds.find((c) => c.active);
        if (!active) return undefined;
        return { type: "credential", id: active.id, label: active.label, method: "oauth" };
      },
      resolve: async (conn: AgyIntegrationConnectionLike) => {
        return this.creds.find((c) => c.id === conn.id)?.value;
      },
    },
  };

  credential: AgyCredentialActivateLike = {
    activate: async ({ credentialID }) => {
      this.calls.push(`credential.activate:${credentialID}`);
      for (const c of this.creds) {
        c.active = c.id === credentialID;
      }
    },
  };
}

describe("AgyCredentialSync", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createTempStore() {
    const dir = mkdtempSync(path.join(os.tmpdir(), "agy-cred-sync-"));
    dirs.push(dir);
    return new AgyAccountStore({
      stateDir: path.join(dir, "state"),
      configFilePath: path.join(dir, "config.json"),
    });
  }

  it("formats credential labels and parses account ids including legacy agy-cli", () => {
    expect(formatAgyCredentialLabel({ label: "work", email: "w@example.com" })).toBe(
      "work (w@example.com)",
    );
    expect(formatAgyCredentialLabel({ label: "work (w@example.com)", email: "w@example.com" })).toBe(
      "work (w@example.com)",
    );
    expect(readAgyCredentialAccountId({ access: "agy-cli" })).toBe(DEFAULT_ACCOUNT_ID);
    expect(
      readAgyCredentialAccountId({ metadata: { accountId: "work-1" }, access: "work-1" }),
    ).toBe("work-1");
  });

  it("syncs all accounts via integration.oauth and restores active account", async () => {
    const store = createTempStore();
    const work = store.createAccount({ label: "work" });
    // Active account stays default while work is created second.
    expect(store.getActiveAccount().id).toBe(DEFAULT_ACCOUNT_ID);

    const harness = new FakeIntegrationHarness();
    const sync = new AgyCredentialSync({
      store,
      integration: harness.integration,
      credential: harness.credential,
      integrationId: "antigravity",
      authMethodId: "agy-cli",
    });

    await sync.syncFromStore();
    expect(harness.creds).toHaveLength(2);
    expect(
      harness.creds.find((c) => c.value.metadata?.accountId === DEFAULT_ACCOUNT_ID)?.active,
    ).toBe(true);
    expect(harness.creds.find((c) => c.value.metadata?.accountId === work.id)?.active).toBe(false);

    harness.calls.length = 0;
    await sync.syncFromStore();
    expect(harness.calls).toEqual(["integration.get"]);
  });

  it("handles credential.switched and credential.updated removal from OpenCode UI", async () => {
    const store = createTempStore();
    const work = store.createAccount({ label: "work" });
    const harness = new FakeIntegrationHarness();
    const onActiveAccountChanged = vi.fn();

    const sync = new AgyCredentialSync({
      store,
      integration: harness.integration,
      credential: harness.credential,
      integrationId: "antigravity",
      authMethodId: "agy-cli",
      onActiveAccountChanged,
    });

    await sync.syncFromStore();
    const workCred = harness.creds.find((c) => c.value.metadata?.accountId === work.id)!;

    await harness.credential.activate({ credentialID: workCred.id });
    await sync.handleCredentialSwitched(workCred.id);
    expect(store.getActiveAccount().id).toBe(work.id);
    expect(onActiveAccountChanged).toHaveBeenCalledTimes(1);

    // Repeating switch when already active should be a no-op.
    await sync.handleCredentialSwitched(workCred.id);
    expect(onActiveAccountChanged).toHaveBeenCalledTimes(1);

    // Removing the isolated credential in OpenCode UI removes it from accounts.json and reverts active to default.
    harness.creds = harness.creds.filter((c) => c.id !== workCred.id);
    await sync.handleCredentialUpdated();
    expect(store.listAccounts().some((a) => a.id === work.id)).toBe(false);
    expect(store.getActiveAccount().id).toBe(DEFAULT_ACCOUNT_ID);
    expect(onActiveAccountChanged).toHaveBeenCalledTimes(2);

    // Removing default credential in OpenCode UI should not immediately recreate it on credential.updated.
    harness.creds = [];
    await sync.handleCredentialUpdated();
    expect(harness.creds).toHaveLength(0);
  });
});
