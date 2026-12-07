# RMBN Virtual Account (standalone)

Rand Merchant Bank Nigeria Virtual Account API v1.0.0.  
**Not wired into Kipit wallet funding yet** — Monnify/Paystack remain live for deposits.

Support: `nigeria.technology@rmb.com.ng`

## What RMB asked for (PDF §3 Onboarding)

| Item | Value to send |
|------|----------------|
| Client Name | Kipit Asset Management Limited |
| API version | v2 (docs 1.0.0) |
| Email (company registered) | Prefer a `@kipit…` / `@mykipit.com` mailbox you control for secrets |
| Base URL for callback webhook | `https://api.a-kipbackend.online` |
| Public IP to whitelist (Kipit → RMB) | `187.127.216.71` (A record for `api.a-kipbackend.online`) |
| Client ID for webhook auth | Generate → `RMBN_WEBHOOK_CLIENT_ID` |
| Client Secret for webhook auth | Generate → `RMBN_WEBHOOK_CLIENT_SECRET` |

After they process this, RMB emails **their** `clientId` / `clientSecret` for outbound API calls → put those in `RMBN_API_CLIENT_ID` / `RMBN_API_CLIENT_SECRET`.

## Endpoints we expose (for RMB)

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/v1/rmbn/oauth/token` | OAuth2 access + refresh (RMB authenticates before webhook) |
| POST | `/v1/rmbn/webhook/payment` | Payment notification webhook |

Full callback URL = base URL + path:

`https://api.a-kipbackend.online/v1/rmbn/webhook/payment`

Use that same path as `callbackPath` when creating virtual accounts.

## Admin / sandbox (Kipit only — does not credit wallets)

Requires admin Bearer token.

- `GET /v1/rmbn/status`
- `GET /v1/rmbn/webhook/events`
- `POST /v1/rmbn/sandbox/token`
- `POST /v1/rmbn/sandbox/create-virtual-account`
- `POST /v1/rmbn/sandbox/get-virtual-account`
- `POST /v1/rmbn/sandbox/disable-virtual-account`
- `POST /v1/rmbn/sandbox/list-virtual-accounts`
- `POST /v1/rmbn/sandbox/list-transactions`
- `POST /v1/rmbn/sandbox/check-payment-status`

Outbound UAT base (default):

`https://api-uat.rmb.com.ng/virtualaccount/openapi/v2`

## Env vars

See `.env.example` (`RMBN_*`).
