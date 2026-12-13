import { apiRequest } from './client';
import type {
  AttachSettlementWalletResponse,
  AttemptPollResponse,
  AuthChallengeResponse,
  AuthVerifyResponse,
  CheckoutPayload,
  CreateAttemptResponse,
  CreatedInvoice,
  Currency,
  Invoice,
  InvoiceStatus,
  Merchant,
  PaymentToken,
  PrepareAttemptResponse,
  Quote,
  Refund,
  RefundAuthorizeResponse,
  RefundMessageResponse,
  RefundPrepareResponse,
  RefundableBalance,
  Settlement,
  SettlementWallet,
  SubmitTxResponse,
} from './types';
import type { SolanaCluster } from '@/lib/config/env';

// 1. Health
export async function getHealth() {
  const { data } = await apiRequest<{ status: string; timestamp: string }>('/health');
  return data;
}

// 2. Authentication
export async function postAuthChallenge(body: { address: string; network: SolanaCluster }) {
  const { data } = await apiRequest<AuthChallengeResponse>('/auth/challenge', {
    method: 'POST',
    body,
  });
  return data;
}

export async function postAuthVerify(body: {
  address: string;
  network: SolanaCluster;
  nonce: string;
  signatureBase58: string;
}) {
  const { data } = await apiRequest<AuthVerifyResponse>('/auth/verify', {
    method: 'POST',
    body,
  });
  return data;
}

export async function postAuthLogout(sessionToken: string) {
  await apiRequest<void>('/auth/logout', {
    method: 'POST',
    bearerToken: sessionToken,
    isMerchantSession: true,
  });
}

// 3. Merchants
export async function createMerchant(
  sessionToken: string,
  body: { name: string; slug?: string; defaultCurrency?: string | null },
) {
  const { data } = await apiRequest<Merchant>('/merchants', {
    method: 'POST',
    bearerToken: sessionToken,
    isMerchantSession: true,
    body,
  });
  return data;
}

export async function listMerchants(sessionToken: string) {
  const { data } = await apiRequest<{ merchants: Merchant[] }>('/merchants', {
    bearerToken: sessionToken,
    isMerchantSession: true,
  });
  return data.merchants;
}

export async function getMerchant(sessionToken: string, id: string) {
  const { data } = await apiRequest<Merchant>(`/merchants/${encodeURIComponent(id)}`, {
    bearerToken: sessionToken,
    isMerchantSession: true,
  });
  return data;
}

export async function updateMerchant(
  sessionToken: string,
  id: string,
  body: { name?: string; defaultCurrency?: string | null; status?: 'active' },
) {
  const { data } = await apiRequest<Merchant>(`/merchants/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    bearerToken: sessionToken,
    isMerchantSession: true,
    body,
  });
  return data;
}

// 4. Settlement Wallets
export async function attachSettlementWallet(
  sessionToken: string,
  merchantId: string,
  body: { address: string; network: SolanaCluster; setAsPrimary?: boolean },
) {
  const { data } = await apiRequest<AttachSettlementWalletResponse>(
    `/merchants/${encodeURIComponent(merchantId)}/settlement-wallets`,
    {
      method: 'POST',
      bearerToken: sessionToken,
      isMerchantSession: true,
      body,
    },
  );
  return data;
}

export async function listSettlementWallets(sessionToken: string, merchantId: string) {
  const { data } = await apiRequest<{ wallets: SettlementWallet[] }>(
    `/merchants/${encodeURIComponent(merchantId)}/settlement-wallets`,
    {
      bearerToken: sessionToken,
      isMerchantSession: true,
    },
  );
  return data.wallets;
}

// 5. Invoices
export async function createInvoice(
  sessionToken: string,
  body: {
    merchantId: string;
    amountMinor: string;
    currencyCode?: string;
    description?: string;
    expirySeconds?: number;
  },
  idempotencyKey?: string,
) {
  const res = await apiRequest<CreatedInvoice>('/invoices', {
    method: 'POST',
    bearerToken: sessionToken,
    isMerchantSession: true,
    idempotencyKey,
    body,
  });
  return {
    invoice: res.data,
    idempotencyStatus: res.headers.get('Idempotency-Status'),
  };
}

export async function listInvoices(
  sessionToken: string,
  params?: {
    merchantId?: string;
    status?: InvoiceStatus | string;
    limit?: number;
    offset?: number;
  },
) {
  const qs = new URLSearchParams();
  if (params?.merchantId) qs.set('merchantId', params.merchantId);
  if (params?.status) qs.set('status', params.status);
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  if (params?.offset !== undefined) qs.set('offset', String(params.offset));
  const query = qs.toString();

  const { data } = await apiRequest<{ invoices: Invoice[] }>(
    `/invoices${query ? `?${query}` : ''}`,
    {
      bearerToken: sessionToken,
      isMerchantSession: true,
    },
  );
  return data.invoices;
}

export async function getInvoice(sessionToken: string, id: string) {
  const { data } = await apiRequest<Invoice>(`/invoices/${encodeURIComponent(id)}`, {
    bearerToken: sessionToken,
    isMerchantSession: true,
  });
  return data;
}

export async function cancelInvoice(sessionToken: string, id: string) {
  const { data } = await apiRequest<Invoice>(`/invoices/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    bearerToken: sessionToken,
    isMerchantSession: true,
  });
  return data;
}

// 6. Reference Data
export async function listCurrencies() {
  const { data } = await apiRequest<{ currencies: Currency[] }>('/currencies');
  return data.currencies.filter((c) => c.isEnabled);
}

export async function listTokens(network?: SolanaCluster) {
  const query = network ? `?network=${encodeURIComponent(network)}` : '';
  const { data } = await apiRequest<{ tokens: PaymentToken[] }>(`/tokens${query}`);
  return data.tokens.filter((t) => t.isEnabled);
}

// 7. Settlements
export async function listSettlements(
  sessionToken: string,
  params?: { merchantId?: string; limit?: number; offset?: number },
) {
  const qs = new URLSearchParams();
  if (params?.merchantId) qs.set('merchantId', params.merchantId);
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  if (params?.offset !== undefined) qs.set('offset', String(params.offset));
  const query = qs.toString();

  const { data } = await apiRequest<{ settlements: Settlement[] }>(
    `/settlements${query ? `?${query}` : ''}`,
    {
      bearerToken: sessionToken,
      isMerchantSession: true,
    },
  );
  return data.settlements;
}

export async function getSettlementRefundable(sessionToken: string, settlementId: string) {
  const { data } = await apiRequest<RefundableBalance>(
    `/settlements/${encodeURIComponent(settlementId)}/refundable`,
    {
      bearerToken: sessionToken,
      isMerchantSession: true,
    },
  );
  return data;
}

// 8. Refunds
export async function createRefund(
  sessionToken: string,
  settlementId: string,
  body: { destinationWallet: string; amountRaw: string },
) {
  const { data } = await apiRequest<Refund>(
    `/settlements/${encodeURIComponent(settlementId)}/refunds`,
    {
      method: 'POST',
      bearerToken: sessionToken,
      isMerchantSession: true,
      body,
    },
  );
  return data;
}

export async function listSettlementRefunds(sessionToken: string, settlementId: string) {
  const { data } = await apiRequest<{ refunds: Refund[] }>(
    `/settlements/${encodeURIComponent(settlementId)}/refunds`,
    {
      bearerToken: sessionToken,
      isMerchantSession: true,
    },
  );
  return data.refunds;
}

export async function getRefund(sessionToken: string, refundId: string) {
  const { data } = await apiRequest<Refund>(`/refunds/${encodeURIComponent(refundId)}`, {
    bearerToken: sessionToken,
    isMerchantSession: true,
  });
  return data;
}

export async function getRefundMessage(sessionToken: string, refundId: string) {
  const { data } = await apiRequest<RefundMessageResponse>(
    `/refunds/${encodeURIComponent(refundId)}/message`,
    {
      bearerToken: sessionToken,
      isMerchantSession: true,
    },
  );
  return data;
}

export async function authorizeRefund(
  sessionToken: string,
  refundId: string,
  signatureBase58: string,
) {
  const { data } = await apiRequest<RefundAuthorizeResponse>(
    `/refunds/${encodeURIComponent(refundId)}/authorize`,
    {
      method: 'POST',
      bearerToken: sessionToken,
      isMerchantSession: true,
      body: { signatureBase58 },
    },
  );
  return data;
}

export async function prepareRefund(sessionToken: string, refundId: string) {
  const { data } = await apiRequest<RefundPrepareResponse>(
    `/refunds/${encodeURIComponent(refundId)}/prepare`,
    {
      method: 'POST',
      bearerToken: sessionToken,
      isMerchantSession: true,
    },
  );
  return data;
}

export async function submitRefund(
  sessionToken: string,
  refundId: string,
  signedTransactionBase64: string,
) {
  const { data } = await apiRequest<SubmitTxResponse>(
    `/refunds/${encodeURIComponent(refundId)}/submit`,
    {
      method: 'POST',
      bearerToken: sessionToken,
      isMerchantSession: true,
      body: { signedTransactionBase64 },
    },
  );
  return data;
}

export async function getRefundStatus(sessionToken: string, refundId: string) {
  const { data } = await apiRequest<{ refund: Refund }>(
    `/refunds/${encodeURIComponent(refundId)}/status`,
    {
      bearerToken: sessionToken,
      isMerchantSession: true,
    },
  );
  return data.refund;
}

export async function cancelRefund(sessionToken: string, refundId: string) {
  const { data } = await apiRequest<Refund>(
    `/refunds/${encodeURIComponent(refundId)}/cancel`,
    {
      method: 'POST',
      bearerToken: sessionToken,
      isMerchantSession: true,
    },
  );
  return data;
}

// 9. Public Checkout
export async function getCheckout(token: string) {
  const { data } = await apiRequest<CheckoutPayload>(`/pay/${encodeURIComponent(token)}`);
  return data;
}

export async function createQuote(token: string, paymentTokenId: string) {
  const { data } = await apiRequest<Quote>(`/pay/${encodeURIComponent(token)}/quote`, {
    method: 'POST',
    body: { paymentTokenId },
  });
  return data;
}

export async function getQuote(token: string, quoteId: string) {
  const { data } = await apiRequest<Quote>(
    `/pay/${encodeURIComponent(token)}/quote/${encodeURIComponent(quoteId)}`,
  );
  return data;
}

export async function createAttempt(token: string, quoteId: string, customerWallet: string) {
  const { data } = await apiRequest<CreateAttemptResponse>(
    `/pay/${encodeURIComponent(token)}/quote/${encodeURIComponent(quoteId)}/attempt`,
    {
      method: 'POST',
      body: { customerWallet },
    },
  );
  return data;
}

export async function prepareAttempt(
  token: string,
  attemptId: string,
  accessToken: string,
  includeAtaCreate = false,
) {
  const { data } = await apiRequest<PrepareAttemptResponse>(
    `/pay/${encodeURIComponent(token)}/attempt/${encodeURIComponent(attemptId)}/prepare`,
    {
      method: 'POST',
      bearerToken: accessToken,
      body: includeAtaCreate ? { includeAtaCreate: true } : {},
    },
  );
  return data;
}

export async function submitAttempt(
  token: string,
  attemptId: string,
  accessToken: string,
  signedTransactionBase64: string,
) {
  const { data } = await apiRequest<SubmitTxResponse>(
    `/pay/${encodeURIComponent(token)}/attempt/${encodeURIComponent(attemptId)}/submit`,
    {
      method: 'POST',
      bearerToken: accessToken,
      body: { signedTransactionBase64 },
    },
  );
  return data;
}

export async function pollAttempt(token: string, attemptId: string, accessToken: string) {
  const { data } = await apiRequest<AttemptPollResponse>(
    `/pay/${encodeURIComponent(token)}/attempt/${encodeURIComponent(attemptId)}`,
    {
      bearerToken: accessToken,
    },
  );
  return data;
}
