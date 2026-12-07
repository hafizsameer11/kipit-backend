import { nanoid } from "nanoid";
import { getConfigJson, setConfigJson } from "../../admin-ops-store.js";
import type { RmbnPaymentNotification, StoredRmbnWebhookEvent } from "./types.js";

const STORE_KEY = "rmbn.webhook.events";
const MAX_EVENTS = 500;

function paymentRef(payload: RmbnPaymentNotification) {
  return (
    payload.paymentreference ??
    payload.paymentReference ??
    payload.sessionid ??
    payload.sessionId ??
    ""
  );
}

export async function findRmbnWebhookByReference(paymentReference: string) {
  if (!paymentReference) return null;
  const events = await getConfigJson<StoredRmbnWebhookEvent[]>(STORE_KEY, []);
  return events.find((e) => e.paymentReference === paymentReference) ?? null;
}

/**
 * Persist inbound RMBN payment notification without wallet credit.
 * Returns duplicate when the same paymentreference was already stored.
 */
export async function recordRmbnWebhookEvent(
  payload: RmbnPaymentNotification,
): Promise<{ duplicate: boolean; event: StoredRmbnWebhookEvent }> {
  const paymentReference = paymentRef(payload);
  const events = await getConfigJson<StoredRmbnWebhookEvent[]>(STORE_KEY, []);

  if (paymentReference) {
    const existing = events.find((e) => e.paymentReference === paymentReference);
    if (existing) return { duplicate: true, event: existing };
  }

  const event: StoredRmbnWebhookEvent = {
    id: nanoid(),
    receivedAt: new Date().toISOString(),
    paymentReference: paymentReference || `rmbn-${Date.now()}`,
    sessionId: payload.sessionid ?? payload.sessionId ?? null,
    virtualAccount: payload.virtualaccount ?? payload.virtualAccount ?? null,
    amount: payload.amount ?? null,
    payload,
    credited: false,
  };

  const next = [event, ...events].slice(0, MAX_EVENTS);
  await setConfigJson(STORE_KEY, next);
  return { duplicate: false, event };
}

export async function listRmbnWebhookEvents(limit = 50) {
  const events = await getConfigJson<StoredRmbnWebhookEvent[]>(STORE_KEY, []);
  return events.slice(0, limit);
}
