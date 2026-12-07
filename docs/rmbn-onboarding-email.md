# Email to send RMB (copy/paste)

**To:** `nigeria.technology@rmb.com.ng`  
**Subject:** Kipit Asset Management Limited — Virtual Account API onboarding (v2)

---

Dear RMB Technology Team,

Please find below our onboarding details for the **RMB Virtual Account Service (API v2 / docs 1.0.0)**, as requested in section 3 of the documentation.

| Field | Value |
|-------|--------|
| **Client Name** | Kipit Asset Management Limited |
| **API version** | v2 (Document Version 1.0.0) |
| **Email** | support@mykipit.com |
| **Base URL for callback webhook** | https://api.a-kipbackend.online |
| **Public IP address to whitelist** | 187.127.216.71 |
| **Client ID for webhook authentication** | *(paste from `docs/rmbn-onboarding-secrets.local.txt`)* |
| **Client Secret for webhook authentication** | *(paste from `docs/rmbn-onboarding-secrets.local.txt`)* |

### Webhook OAuth (section 5)

We have implemented OAuth2 for webhook security as specified:

- **Request Access Token / Token Refresh:** `POST https://api.a-kipbackend.online/v1/rmbn/oauth/token`  
  Body matches your §4 definition (`clientId`, `clientSecret`, `grantType: client_credentials`, `scope`, and refresh flow).
- **Payment notification webhook:** `POST https://api.a-kipbackend.online/v1/rmbn/webhook/payment`  
  (`callbackPath` = `/v1/rmbn/webhook/payment`)

Please process onboarding and securely share our outbound **clientId** and **clientSecret** for the Virtual Account UAT API to this email.

Regards,  
[Your name]  
Kipit Asset Management Limited  
support@mykipit.com

---

**Before sending:** open `docs/rmbn-onboarding-secrets.local.txt` (generated locally, not committed) and paste the Client ID / Secret into the table. Confirm the company email mailbox can receive secrets from RMB.
