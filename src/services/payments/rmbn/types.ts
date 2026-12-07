/** RMBN Virtual Account API types (docs v1.0.0). Standalone — not wired into wallet funding yet. */

export type RmbnTokenResponse = {
  accessToken: string;
  tokenType: "Bearer";
  expiresIn: number;
  refreshToken: string;
  scope: string;
};

export type RmbnCreateVirtualAccountInput = {
  virtualAccountName: string;
  settlementAccount: string;
  settlementAccountName: string;
  /** Path only, e.g. `/v1/rmbn/webhook/payment` — prefixed with onboarded base URL. */
  callbackPath: string;
};

export type RmbnCreateVirtualAccountResult = {
  responseCode?: string;
  responsecode?: string;
  responseMessage?: string;
  responsemessage?: string;
  virtualAccount?: string;
  virtualaccount?: string;
  virtualAccountName?: string;
  virtualaccountname?: string;
  callbackPath?: string;
  callbackpath?: string;
};

export type RmbnPaymentNotification = {
  responsecode?: string;
  responseCode?: string;
  virtualaccount?: string;
  virtualAccount?: string;
  virtualaccountname?: string;
  virtualAccountName?: string;
  settlementaccount?: string;
  settlementAccount?: string;
  amount?: string;
  netamount?: string;
  netAmount?: string;
  channel?: string;
  trandate?: string;
  tranDate?: string;
  paymentreference?: string;
  paymentReference?: string;
  narration?: string;
  sessionid?: string;
  sessionId?: string;
  originatoraccount?: string;
  originatorAccount?: string;
  originatorname?: string;
  originatorName?: string;
  originatorbankcode?: string;
  originatorBankCode?: string;
  originatorbankname?: string;
  originatorBankName?: string;
};

export type StoredRmbnWebhookEvent = {
  id: string;
  receivedAt: string;
  paymentReference: string;
  sessionId: string | null;
  virtualAccount: string | null;
  amount: string | null;
  payload: RmbnPaymentNotification;
  /** Not credited to wallet until RMBN is switched into the funding flow. */
  credited: false;
};
