import { createDefaultAccountStore } from "@misakacloud/opencode-agy-acp/accounts";
import { createServiceHost } from "@openchamber/sdk";
import { createServiceServer, type ServiceOptions } from "./app";

const portValue = process.env.OPENCHAMBER_SERVICE_PORT ?? "";
const port = Number(portValue);
const token = process.env.OPENCHAMBER_SERVICE_TOKEN;

if (!/^\d+$/.test(portValue) || !Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error("OPENCHAMBER_SERVICE_PORT must be an integer from 1 to 65535");
}
if (!token?.trim()) {
  throw new Error("OPENCHAMBER_SERVICE_TOKEN is required");
}

let providerAccounts: ServiceOptions["providerAccounts"];
if (process.env.OPENCHAMBER_HOST_CALLBACK_URL?.trim()) {
  try {
    providerAccounts = createServiceHost({ env: process.env }).providerAccounts;
  } catch {
    providerAccounts = undefined;
  }
}

const server = createServiceServer({
  store: createDefaultAccountStore(),
  token,
  providerAccounts,
});
server.listen(port, "127.0.0.1");

let closing = false;
function shutdown(): void {
  if (closing) return;
  closing = true;
  setTimeout(() => process.exit(0), 5_000).unref();
  server.close();
  server.closeIdleConnections();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
