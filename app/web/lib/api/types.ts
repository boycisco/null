import type { SolanaCluster } from '@/lib/config/env';

export type ApiErrorCode =
  | 'ACCOUNT_INACTIVE'
  | 'ACTIVE_ATTEMPT_EXISTS'
  | 'ATTEMPT_EXPIRED'
  | 'ATTEMPT_NOT_PREPARABLE'
  | 'ATTEMPT_NOT_PREPARED'
  | 'ATTEMPT_TOKEN_MISMATCH'
  | 'CHALLENGE_CONSUMED'
  | 'CHALLENGE_EXPIRED'
  | 'CHALLENGE_MISMATCH'
  | 'CHALLENGE_NOT_FOUND'
  | 'CONFLICT'
  | 'CURRENCY_REQUIRED'
  | 'IDEMPOTENCY_IN_FLIGHT'
  | 'IDEMPOTENCY_MISMATCH'
  | 'ILLEGAL_TRANSITION'
  | 'INSUFFICIENT_REFUNDABLE_BALANCE'
  | 'INTERNAL_ERROR'
  | 'INVALID_ADDRESS'
  | 'INVALID_SIGNATURE'
  | 'INVOICE_EXPIRED'
  | 'INVOICE_MISSING_SETTLEMENT_WALLET'
  | 'INVOICE_NOT_OPEN'
  | 'INVOICE_NOT_PAYABLE'
  | 'INVOICE_PAID'
  | 'LIVE_SUBMISSION_DISABLED'
  | 'MERCHANT_INACTIVE'
  | 'MESSAGE_HASH_MISMATCH'
  | 'MISSING_AUTH'
  | 'NETWORK_MISMATCH'
  | 'NOT_FOUND'
  | 'NO_PRIMARY_WALLET'
  | 'NO_SWAP_PROVIDER'
  | 'PRICE_MOVED'
  | 'PRICE_STALE'
  | 'PRICE_UNAVAILABLE'
  | 'PRICE_UNKNOWN'
  | 'QUOTE_ALREADY_CONSUMED'
  | 'QUOTE_EXPIRED'
  | 'QUOTE_MISSING_PROVIDER_RESPONSE'
  | 'QUOTE_NOT_ACTIVE'
  | 'RATE_LIMITED'
  | 'REFUND_NOT_AUTHORIZABLE'
  | 'REFUND_NOT_AUTHORIZED'
  | 'REFUND_NOT_CANCELLABLE'
  | 'REFUND_NOT_PREPARED'
  | 'REFUND_RACE'
  | 'REFUND_TO_SELF'
  | 'SESSION_EXPIRED'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_REVOKED'
  | 'SETTLEMENT_NOT_VERIFIED'
  | 'SIG_ALREADY_USED'
  | 'TOKEN_NETWORK_MISMATCH'
  | 'UNAUTHORIZED'
  | 'UNSUPPORTED_ASSET'
  | 'VALIDATION_ERROR'
  | 'WALLET_UNVERIFIED'
  | string;

export interface AuthChallengeResponse {
  nonce: string;
  message: string;
  expiresAt: string;
}

export interface AuthVerifyResponse {
  userId: string;
  sessionToken: string;
  sessionExpiresAt: string;
}

export type MerchantStatus = 'pending' | 'active' | 'suspended' | 'disabled';

export interface Merchant {
  id: string;
  userId: string;
  name: string;
  slug: string;
  defaultCurrency: string | null;
  status: MerchantStatus;
  createdAt: string;
  updatedAt: string;
}

export interface SettlementWallet {
  id: string;
  merchantId: string;
  network: SolanaCluster;
  address: string;
  verifiedAt: string;
  isPrimary: boolean;
  createdAt: string;
}

export type UsdcAtaStatus = 'exists' | 'missing' | 'unknown';

export interface AttachSettlementWalletResponse {
  wallet: SettlementWallet;
  usdcAta: string;
  usdcAtaStatus: UsdcAtaStatus;
  warning?: string;
}

export interface Currency {
  code: string;
  name: string;
  symbol: string;
  decimals: number;
  isEnabled: boolean;
}

export interface PaymentToken {
  id: string;
  network: SolanaCluster;
  mintAddress: string;
  tokenProgram: string;
  symbol: string;
  name: string;
  decimals: number;
  isStablecoin: boolean;
  riskStatus: string;
  isEnabled: boolean;
}

export type InvoiceStatus =
  | 'draft'
  | 'open'
  | 'partially_paid'
  | 'paid'
  | 'expired'
  | 'cancelled';

export interface Invoice {
  id: string;
  merchantId: string;
  amountMinor: string;
  currencyCode: string;
  settlementAsset: string;
  settlementMint: string;
  settlementNetwork: SolanaCluster;
  settlementTargetRaw: string;
  status: InvoiceStatus;
  description: string | null;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreatedInvoice extends Invoice {
  paymentLinkToken: string;
  checkoutUrl: string;
}

export interface Settlement {
  id: string;
  invoiceId: string;
  paymentAttemptId: string;
  transactionId: string;
  merchantWallet: string;
  network: SolanaCluster;
  settlementMint: string;
  amountRaw: string;
  outstandingBeforeRaw: string;
  surplusRaw: string;
  status: string;
  verifiedAt: string;
  createdAt: string;
}

export interface RefundableBalance {
  settlementAmount: string;
  reserved: string;
  available: string;
}

export type RefundStatus =
  | 'pending'
  | 'authorized'
  | 'submitted'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'pending_reconciliation'
  | 'expired';

export interface Refund {
  id: string;
  settlementId: string;
  destinationWallet: string;
  amountRaw: string;
  status: RefundStatus;
  authorizedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface RefundMessageResponse {
  message: string;
  merchantWallet: string;
  refund: Refund;
}

export interface RefundAuthorizeResponse extends Refund {
  alreadyAuthorized: boolean;
}

export interface RefundPrepareResponse {
  messageBase64: string;
  summary: {
    from: string;
    to: string;
    fromAta: string;
    toAta: string;
    mint: string;
    amountRaw: string;
    decimals: number;
    feePayer: string;
    recentBlockhash: string;
    lastValidBlockHeight: number;
    network: SolanaCluster;
    ataCreatePayer: string;
    ataCreateRentLamports: number;
  };
}

export interface SubmitTxResponse {
  signature: string;
  broadcast: boolean;
  replayed: boolean;
}

export interface CheckoutPayload {
  invoicePublicId: string;
  merchantName: string;
  amountMinor: string;
  amountDisplay: string;
  currencyCode: string;
  currencySymbol: string;
  settlementAsset: string;
  settlementTargetRaw: string;
  settlementTargetDisplay: string;
  outstandingTargetRaw: string;
  activeAttempt: null | { expiresAt: string };
  network: SolanaCluster;
  description: string | null;
  expiresAt: string;
  status: InvoiceStatus;
  isExpired: boolean;
  availableTokens: PaymentToken[];
}

export interface Quote {
  id: string;
  invoiceId: string;
  paymentTokenId: string;
  inputAmountRaw: string;
  expectedOutputRaw: string;
  minimumOutputRaw: string;
  provider: null | 'jupiter';
  status: 'active' | 'consumed' | 'expired' | 'invalidated';
  expiresAt: string;
  createdAt: string;
  isExpired?: boolean;
}

export type AttemptStatus =
  | 'preparing'
  | 'awaiting_signature'
  | 'submitted'
  | 'confirming'
  | 'succeeded'
  | 'underpaid'
  | 'failed'
  | 'pending_reconciliation'
  | 'expired'
  | 'customer_rejected'
  | 'rejected';

export interface PaymentAttempt {
  id: string;
  invoiceId?: string;
  quoteId?: string;
  customerWallet: string;
  inputAmountRaw: string;
  minimumOutputRaw: string;
  status: AttemptStatus;
  expiresAt: string;
  createdAt: string;
  updatedAt?: string;
}

export interface CreateAttemptResponse {
  attempt: PaymentAttempt;
  accessToken: string;
  accessTokenExpiresAt: string;
}

export interface PrepareAttemptResponse {
  messageBase64: string;
  summary: Record<string, unknown>;
  expiresAt: string;
}

export interface AttemptPollResponse {
  attempt: PaymentAttempt;
  settlement: null | {
    id: string;
    invoiceId: string;
    paymentAttemptId: string;
    transactionId: string;
    amountRaw: string;
    outstandingBeforeRaw: string;
    surplusRaw: string;
    invoiceStatusAfter: 'paid' | 'partially_paid';
    verifiedAt: string;
  };
  invoice: {
    status: InvoiceStatus | 'unknown';
  };
}
