import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envPath = path.join(root, ".env");
const secretsPath = path.join(root, "docs", "rmbn-onboarding-secrets.local.txt");

const clientId = crypto.randomUUID();
const clientSecret = crypto.randomBytes(32).toString("base64");
const tokenSecret = crypto.randomBytes(32).toString("hex");

let env = fs.readFileSync(envPath, "utf8");
if (env.includes("RMBN_WEBHOOK_CLIENT_ID=")) {
  // Replace empty or existing webhook pair only if empty
  const idMatch = env.match(/^RMBN_WEBHOOK_CLIENT_ID=(.*)$/m);
  if (idMatch && idMatch[1].trim()) {
    console.log("RMBN_WEBHOOK_CLIENT_ID already set — leaving .env unchanged");
    console.log("See docs/rmbn-onboarding-secrets.local.txt if present");
    process.exit(0);
  }
  env = env
    .replace(/^RMBN_WEBHOOK_CLIENT_ID=.*$/m, `RMBN_WEBHOOK_CLIENT_ID=${clientId}`)
    .replace(/^RMBN_WEBHOOK_CLIENT_SECRET=.*$/m, `RMBN_WEBHOOK_CLIENT_SECRET=${clientSecret}`)
    .replace(/^RMBN_WEBHOOK_TOKEN_SECRET=.*$/m, `RMBN_WEBHOOK_TOKEN_SECRET=${tokenSecret}`);
  if (!/^RMBN_API_BASE_URL=/m.test(env)) {
    env += `
RMBN_API_BASE_URL=https://api-uat.rmb.com.ng/virtualaccount/openapi/v2
RMBN_API_CLIENT_ID=
RMBN_API_CLIENT_SECRET=
RMBN_SETTLEMENT_ACCOUNT=
RMBN_SETTLEMENT_ACCOUNT_NAME=Kipit Asset Management Limited
RMBN_WEBHOOK_CALLBACK_PATH=/v1/rmbn/webhook/payment
`;
  }
  fs.writeFileSync(envPath, env);
} else {
  fs.appendFileSync(
    envPath,
    `
# RMBN Virtual Account (standalone — not in funding flow)
RMBN_API_BASE_URL=https://api-uat.rmb.com.ng/virtualaccount/openapi/v2
RMBN_API_CLIENT_ID=
RMBN_API_CLIENT_SECRET=
RMBN_SETTLEMENT_ACCOUNT=
RMBN_SETTLEMENT_ACCOUNT_NAME=Kipit Asset Management Limited
RMBN_WEBHOOK_CLIENT_ID=${clientId}
RMBN_WEBHOOK_CLIENT_SECRET=${clientSecret}
RMBN_WEBHOOK_TOKEN_SECRET=${tokenSecret}
RMBN_WEBHOOK_CALLBACK_PATH=/v1/rmbn/webhook/payment
`,
  );
}

fs.writeFileSync(
  secretsPath,
  `DO NOT COMMIT — Kipit webhook OAuth for RMB onboarding

Client Name: Kipit Asset Management Limited
API version: v2 (docs 1.0.0)
Email: support@mykipit.com   ← change if they require a different company mailbox
Base URL for callback webhook: https://api.a-kipbackend.online
Public IP to whitelist: 187.127.216.71
Client ID for webhook authentication: ${clientId}
Client Secret for webhook authentication: ${clientSecret}

OAuth token endpoint (for RMB): https://api.a-kipbackend.online/v1/rmbn/oauth/token
Payment webhook path (callbackPath): /v1/rmbn/webhook/payment
Full callback URL: https://api.a-kipbackend.online/v1/rmbn/webhook/payment

Internal token signing secret (do not send to RMB): ${tokenSecret}
`,
);

console.log("Wrote webhook credentials to .env and docs/rmbn-onboarding-secrets.local.txt");
console.log({ clientId, clientSecret });
