import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { AgyAccountStore } from "@misakacloud/opencode-agy-acp/accounts";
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
          env: { MY_VAR: "~/custom" },
        }),
      });
      expect(patchCfg.status).toBe(200);
      const patchJson = (await patchCfg.json()) as {
        config: { storageDir: string; autoDetectExistingToolHomes: boolean; env: Record<string, string> };
      };
      expect(patchJson.config.storageDir).toBe("custom-subdir");
      expect(patchJson.config.autoDetectExistingToolHomes).toBe(false);
      expect(patchJson.config.env).toEqual({ MY_VAR: "~/custom" });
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
});
