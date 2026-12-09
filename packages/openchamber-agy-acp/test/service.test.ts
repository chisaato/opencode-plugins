import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { AgyAccountStore, AgyOidcSessionManager } from "@misakacloud/opencode-agy-acp/accounts";
import { AgyStepsStore } from "@misakacloud/opencode-agy-acp/steps";
import { afterEach, describe, expect, it } from "vitest";
import { createServiceServer } from "../service/app.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("openchamber-agy-acp service", () => {
  it("enforces bearer auth and supports account CRUD and switching", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "oc-agy-svc-"));
    cleanupDirs.push(stateDir);
    const store = new AgyAccountStore({ stateDir, baseEnv: { HOME: stateDir }, platform: "linux" });
    const server = createServiceServer({ store, token: "test-secret" });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      authorization: "Bearer test-secret",
      "content-type": "application/json",
    };

    try {
      const health = await fetch(`${baseUrl}/health`);
      expect(health.status).toBe(200);

      const unauth = await fetch(`${baseUrl}/api/accounts`);
      expect(unauth.status).toBe(401);

      const createdRes = await fetch(`${baseUrl}/api/accounts`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ label: "Personal" }),
      });
      expect(createdRes.status).toBe(201);
      const createdJson = (await createdRes.json()) as {
        account: { id: string; label: string };
        accounts: unknown[];
      };
      expect(createdJson.account.label).toBe("Personal");
      expect(createdJson.accounts).toHaveLength(2);

      const activeRes = await fetch(`${baseUrl}/api/accounts/active`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ id: createdJson.account.id }),
      });
      expect(activeRes.status).toBe(200);
      const activeJson = (await activeRes.json()) as { activeAccountId: string };
      expect(activeJson.activeAccountId).toBe(createdJson.account.id);

      const renameRes = await fetch(
        `${baseUrl}/api/accounts/${encodeURIComponent(createdJson.account.id)}`,
        {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({ label: "Personal Alt" }),
        },
      );
      expect(renameRes.status).toBe(200);
      const renameJson = (await renameRes.json()) as { account: { label: string } };
      expect(renameJson.account.label).toBe("Personal Alt");

      const deleteRes = await fetch(
        `${baseUrl}/api/accounts/${encodeURIComponent(createdJson.account.id)}`,
        {
          method: "DELETE",
          headers: authHeaders,
        },
      );
      expect(deleteRes.status).toBe(200);
      const deleteJson = (await deleteRes.json()) as { activeAccountId: string };
      expect(deleteJson.activeAccountId).toBe("default");

      const getCfg = await fetch(`${baseUrl}/api/config`, {
        headers: { authorization: "Bearer test-secret" },
      });
      expect(getCfg.status).toBe(200);

      const patchCfg = await fetch(`${baseUrl}/api/config`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          storageDir: "custom-subdir",
          autoDetectExistingToolHomes: false,
          syncUsageOnActiveSession: false,
          env: { MY_VAR: "~/custom" },
        }),
      });
      expect(patchCfg.status).toBe(200);
      const patchJson = (await patchCfg.json()) as {
        config: {
          storageDir: string;
          autoDetectExistingToolHomes: boolean;
          syncUsageOnActiveSession: boolean;
          env: Record<string, string>;
        };
      };
      expect(patchJson.config.storageDir).toBe("custom-subdir");
      expect(patchJson.config.autoDetectExistingToolHomes).toBe(false);
      expect(patchJson.config.syncUsageOnActiveSession).toBe(false);
      expect(patchJson.config.env).toEqual({ MY_VAR: "~/custom" });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports token import and manual usage query endpoints", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "oc-agy-usage-svc-"));
    cleanupDirs.push(stateDir);
    const store = new AgyAccountStore({ stateDir, baseEnv: { HOME: stateDir }, platform: "linux" });
    const server = createServiceServer({
      store,
      token: "test-secret",
      fetchQuota: async (s, accountId) =>
        s.saveQuota({
          accountId,
          fetchedAt: 123_456,
          source: "manual",
          tier: "Google AI Ultra",
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  name: "Five Hour Limit Remaining",
                  window: "5h",
                  remainingFraction: 0.85,
                },
              ],
            },
          ],
        }),
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      authorization: "Bearer test-secret",
      "content-type": "application/json",
    };

    try {
      const createdRes = await fetch(`${baseUrl}/api/accounts`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ label: "Imported" }),
      });
      expect(createdRes.status).toBe(201);
      const created = (await createdRes.json()) as { account: { id: string; status: string } };
      expect(created.account.status).toBe("unauthenticated");

      const importRes = await fetch(
        `${baseUrl}/api/accounts/${encodeURIComponent(created.account.id)}/token`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            tokenJson: JSON.stringify({
              id_token_email: "svc@example.com",
              token: { access_token: "ya29.svc", refresh_token: "1//svc" },
            }),
          }),
        },
      );
      expect(importRes.status).toBe(200);
      const importJson = (await importRes.json()) as {
        account: { status: string; email?: string };
      };
      expect(importJson.account.status).toBe("signed_in");
      expect(importJson.account.email).toBe("svc@example.com");

      const usageRes = await fetch(
        `${baseUrl}/api/accounts/${encodeURIComponent(created.account.id)}/usage`,
        {
          method: "POST",
          headers: { authorization: "Bearer test-secret" },
        },
      );
      expect(usageRes.status).toBe(200);
      const usageJson = (await usageRes.json()) as {
        quota: { tier?: string; groups: Array<{ name: string }> };
        accounts: Array<{ id: string; quota?: { fetchedAt: number } }>;
      };
      expect(usageJson.quota.tier).toBe("Google AI Ultra");
      expect(usageJson.quota.groups[0]?.name).toBe("Gemini Models");
      expect(usageJson.accounts.find((a) => a.id === created.account.id)?.quota?.fetchedAt).toBe(
        123_456,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("serves GET and DELETE /api/steps endpoints behind bearer auth", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "oc-agy-steps-svc-"));
    cleanupDirs.push(stateDir);
    const store = new AgyAccountStore({ stateDir, baseEnv: { HOME: stateDir }, platform: "linux" });
    const stepsStore = new AgyStepsStore({ resolveStateDir: () => store.stateDir });
    stepsStore.recordUpdate({
      sessionId: "ses_alpha",
      directory: "/repo/demo",
      modelId: "gemini-3-pro",
      steps: [
        { title: "Prepare", status: "done" },
        { title: "Verify", status: "in_progress" },
      ],
    });
    stepsStore.recordUpdate({
      sessionId: "ses_beta",
      steps: [{ title: "Another task", status: "pending" }],
    });

    const server = createServiceServer({ store, stepsStore, token: "test-secret" });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = { authorization: "Bearer test-secret" };

    try {
      const unauth = await fetch(`${baseUrl}/api/steps`);
      expect(unauth.status).toBe(401);

      const listRes = await fetch(`${baseUrl}/api/steps`, { headers: authHeaders });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as {
        sessions: Array<{ sessionId: string }>;
        stateFilePath: string;
      };
      expect(listJson.sessions.map((s) => s.sessionId)).toContain("ses_alpha");
      expect(listJson.stateFilePath).toBe(stepsStore.stepsDir);
      expect(existsSync(stepsStore.sessionFilePath("ses_alpha"))).toBe(true);

      const oneRes = await fetch(`${baseUrl}/api/steps/ses_alpha`, { headers: authHeaders });
      expect(oneRes.status).toBe(200);
      const oneJson = (await oneRes.json()) as {
        session: { sessionId: string; summary: string } | null;
      };
      expect(oneJson.session?.sessionId).toBe("ses_alpha");
      expect(oneJson.session?.summary).toBe("1/2 done · Verify");

      const missingRes = await fetch(`${baseUrl}/api/steps/ses_missing`, { headers: authHeaders });
      expect(missingRes.status).toBe(200);
      expect(((await missingRes.json()) as { session: unknown }).session).toBeNull();

      const delOne = await fetch(`${baseUrl}/api/steps/ses_alpha`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(delOne.status).toBe(200);
      const delOneJson = (await delOne.json()) as {
        deleted: boolean;
        sessions: Array<{ sessionId: string }>;
      };
      expect(delOneJson.deleted).toBe(true);
      expect(delOneJson.sessions.map((s) => s.sessionId)).toEqual(["ses_beta"]);

      const clearRes = await fetch(`${baseUrl}/api/steps`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(clearRes.status).toBe(200);
      const clearJson = (await clearRes.json()) as { cleared: boolean; sessions: unknown[] };
      expect(clearJson.cleared).toBe(true);
      expect(clearJson.sessions).toEqual([]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("serves active account cached quota via POST /quota and syncs providerAccounts on switch", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "oc-agy-quota-svc-"));
    cleanupDirs.push(stateDir);
    const store = new AgyAccountStore({ stateDir, baseEnv: { HOME: stateDir }, platform: "linux" });
    const work = store.createAccount({ label: "Work" });
    store.importAccountToken(work.id, {
      tokenJson: JSON.stringify({
        token: {
          access_token: "ya29.work",
          refresh_token: "1//work",
        },
        id_token_email: "work@example.com",
      }),
    });
    store.saveQuota({
      accountId: "default",
      fetchedAt: 100_000,
      source: "manual",
      tier: "Free",
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gem-5h", name: "Five Hour", window: "5h", remainingFraction: 0.9 },
          ],
        },
      ],
    });
    store.saveQuota({
      accountId: work.id,
      fetchedAt: 200_000,
      source: "active_session",
      tier: "Google AI Ultra",
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gem-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remainingFraction: 0.75,
              resetTime: "2026-12-10T10:00:00Z",
            },
          ],
        },
        {
          name: "Claude and GPT (3P)",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remainingFraction: 0.4,
            },
          ],
        },
      ],
    });

    const activated: Array<{ providerId: string; accountId: string; expectedActiveAccountId?: string }> = [];
    const server = createServiceServer({
      store,
      token: "test-secret",
      providerAccounts: {
        list: async () => [
          {
            id: "antigravity",
            name: "Antigravity (ACP)",
            accounts: [
              { id: "cred-default", label: "System Default", plan: null, active: true },
              { id: "cred-work", label: "Work (work@example.com)", plan: null, active: false },
            ],
          },
        ],
        activate: async (input) => {
          activated.push(input);
          return {
            status: "activated",
            provider: { id: "antigravity", name: "Antigravity (ACP)", accounts: [] },
          };
        },
      },
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      authorization: "Bearer test-secret",
      "content-type": "application/json",
    };

    try {
      const badQuota = await fetch(`${baseUrl}/quota`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ v: 1, requestId: "r1", method: "bogus", provider: "ext-opencode-agy-acp", input: { credentials: {} } }),
      });
      expect(badQuota.status).toBe(400);

      const defaultQuotaRes = await fetch(`${baseUrl}/quota`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          v: 1,
          requestId: "r2",
          method: "usage.read",
          provider: "ext-opencode-agy-acp",
          input: { credentials: {} },
        }),
      });
      expect(defaultQuotaRes.status).toBe(200);
      const defaultQuota = (await defaultQuotaRes.json()) as {
        ok: boolean;
        data: {
          ok: boolean;
          configured: boolean;
          planLabel?: string;
          usage: { windows: Record<string, { usedPercent: number | null }> } | null;
        };
      };
      expect(defaultQuota.ok).toBe(true);
      expect(defaultQuota.data.ok).toBe(true);
      expect(defaultQuota.data.configured).toBe(true);
      expect(defaultQuota.data.planLabel).toBe("System Default · Free");
      expect(Object.keys(defaultQuota.data.usage?.windows ?? {})).toEqual(["Gemini · 5h"]);
      expect(defaultQuota.data.usage?.windows["Gemini · 5h"]?.usedPercent).toBe(10);

      const switchRes = await fetch(`${baseUrl}/api/accounts/active`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ id: work.id }),
      });
      expect(switchRes.status).toBe(200);
      expect(activated).toEqual([
        {
          providerId: "antigravity",
          accountId: "cred-work",
          expectedActiveAccountId: "cred-default",
        },
      ]);

      const workQuotaRes = await fetch(`${baseUrl}/quota`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          v: 1,
          requestId: "r3",
          method: "usage.read",
          provider: "ext-opencode-agy-acp",
          input: { credentials: {} },
        }),
      });
      expect(workQuotaRes.status).toBe(200);
      const workQuota = (await workQuotaRes.json()) as {
        ok: boolean;
        data: {
          ok: boolean;
          planLabel?: string;
          usage: {
            windows: Record<
              string,
              { usedPercent: number | null; windowSeconds: number | null; resetAt: number | null }
            >;
          } | null;
        };
      };
      expect(workQuota.data.planLabel).toBe("Work (work@example.com) · Google AI Ultra");
      expect(workQuota.data.usage?.windows["Gemini · 5h"]).toEqual({
        usedPercent: 25,
        windowSeconds: 5 * 3600,
        resetAt: Date.parse("2026-12-10T10:00:00Z"),
      });
      expect(workQuota.data.usage?.windows["Claude & GPT · Weekly"]).toEqual({
        usedPercent: 60,
        windowSeconds: 7 * 86400,
        resetAt: null,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports OIDC login start, complete, and cancel endpoints", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "oc-agy-oidc-svc-"));
    cleanupDirs.push(stateDir);
    const store = new AgyAccountStore({ stateDir, baseEnv: { HOME: stateDir }, platform: "linux" });
    const work = store.createAccount({ label: "Work" });

    let cancelledSessions = 0;
    const oidcManager = new AgyOidcSessionManager({
      startLogin: async ({ account }) => ({
        id: "oidc-sess-1",
        accountId: account.id,
        authUrl: "https://accounts.google.com/o/oauth2/auth?client_id=svc&state=s1",
        submitCode: async (codeOrUrl) => {
          expect(codeOrUrl).toBe("https://antigravity.google/oauth-callback?code=4/ok");
          store.importAccountToken(account.id, {
            tokenJson: JSON.stringify({
              id_token_email: "oidc@example.com",
              token: { access_token: "ya29.oidc", refresh_token: "1//oidc" },
            }),
          });
        },
        cancel: () => {
          cancelledSessions += 1;
        },
      }),
    });

    const server = createServiceServer({ store, token: "test-secret", oidcManager });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      authorization: "Bearer test-secret",
      "content-type": "application/json",
    };

    try {
      const startRes = await fetch(`${baseUrl}/api/accounts/${work.id}/oidc/start`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(startRes.status).toBe(200);
      const startJson = (await startRes.json()) as {
        sessionId: string;
        accountId: string;
        authUrl: string;
      };
      expect(startJson.sessionId).toBe("oidc-sess-1");
      expect(startJson.accountId).toBe(work.id);
      expect(startJson.authUrl).toBe(
        "https://accounts.google.com/o/oauth2/auth?client_id=svc&state=s1",
      );

      const completeRes = await fetch(`${baseUrl}/api/accounts/${work.id}/oidc/complete`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          sessionId: startJson.sessionId,
          codeOrUrl: "https://antigravity.google/oauth-callback?code=4/ok",
        }),
      });
      expect(completeRes.status).toBe(200);
      const completeJson = (await completeRes.json()) as {
        account: { id: string; status: string; email?: string };
      };
      expect(completeJson.account.id).toBe(work.id);
      expect(completeJson.account.status).toBe("signed_in");
      expect(completeJson.account.email).toBe("oidc@example.com");

      const start2 = await fetch(`${baseUrl}/api/accounts/${work.id}/oidc/start`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(start2.status).toBe(200);

      const cancelRes = await fetch(`${baseUrl}/api/accounts/${work.id}/oidc`, {
        method: "DELETE",
        headers: authHeaders,
      });
      expect(cancelRes.status).toBe(200);
      expect(((await cancelRes.json()) as { cancelled: boolean }).cancelled).toBe(true);
      expect(cancelledSessions).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refreshes missing/stale quota on POST /quota and returns configured=false when unauthenticated", async () => {
    const stateDir = mkdtempSync(path.join(os.tmpdir(), "oc-agy-quota-live-"));
    cleanupDirs.push(stateDir);
    const store = new AgyAccountStore({ stateDir, baseEnv: { HOME: stateDir }, platform: "linux" });
    const work = store.createAccount({ label: "LiveWork" });
    store.setActiveAccount(work.id);

    let fetchCalls = 0;
    const server = createServiceServer({
      store,
      token: "test-secret",
      fetchQuota: async (s, accountId) => {
        fetchCalls += 1;
        return s.saveQuota({
          accountId,
          fetchedAt: Date.now(),
          source: "manual",
          tier: "Pro",
          groups: [
            {
              name: "Gemini Models",
              buckets: [{ id: "gem-5h", name: "Five Hour", window: "5h", remainingFraction: 0.8 }],
            },
          ],
        });
      },
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const authHeaders = {
      authorization: "Bearer test-secret",
      "content-type": "application/json",
    };

    try {
      const unauthRes = await fetch(`${baseUrl}/quota`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          v: 1,
          requestId: "q-unauth",
          method: "usage.read",
          provider: "ext-opencode-agy-acp",
          input: { credentials: {} },
        }),
      });
      expect(unauthRes.status).toBe(200);
      const unauthJson = (await unauthRes.json()) as {
        ok: boolean;
        data: { ok: boolean; configured: boolean };
      };
      expect(unauthJson.ok).toBe(true);
      expect(unauthJson.data.configured).toBe(false);
      expect(fetchCalls).toBe(0);

      store.importAccountToken(work.id, {
        tokenJson: JSON.stringify({
          id_token_email: "live@example.com",
          token: { access_token: "ya29.live", refresh_token: "1//live" },
        }),
      });

      const liveRes = await fetch(`${baseUrl}/quota`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          v: 1,
          requestId: "q-live",
          method: "usage.read",
          provider: "ext-opencode-agy-acp",
          input: { credentials: {} },
        }),
      });
      expect(liveRes.status).toBe(200);
      const liveJson = (await liveRes.json()) as {
        ok: boolean;
        data: {
          ok: boolean;
          configured: boolean;
          planLabel?: string;
          usage: { windows: Record<string, { usedPercent: number | null }> } | null;
        };
      };
      expect(fetchCalls).toBe(1);
      expect(liveJson.data.ok).toBe(true);
      expect(liveJson.data.configured).toBe(true);
      expect(liveJson.data.planLabel).toBe("LiveWork (live@example.com) · Pro");
      expect(liveJson.data.usage?.windows["Gemini · 5h"]?.usedPercent).toBe(20);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
