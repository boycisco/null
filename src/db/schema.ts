import {
  bigint,
  boolean,
  check,
  integer,
  index,
  jsonb,
  numeric,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// =============================================================================
// Identity
// =============================================================================

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    email: varchar('email', { length: 320 }),
    emailVerifiedAt: timestamp('email_verified_at', { withTimezone: true }),
    status: varchar('status', { length: 30 }).notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    emailUq: uniqueIndex('users_email_uq').on(t.email),
  }),
);

export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    tokenHashUq: uniqueIndex('sessions_token_hash_uq').on(t.tokenHash),
    userIdx: index('sessions_user_idx').on(t.userId),
    expiresIdx: index('sessions_expires_idx').on(t.expiresAt),
  }),
);

export const walletChallenges = pgTable(
  'wallet_challenges',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    walletAddress: text('wallet_address').notNull(),
    network: varchar('network', { length: 30 }).notNull(),
    nonceHash: text('nonce_hash').notNull(),
    message: text('message').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    consumedAt: timestamp('consumed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    nonceHashUq: uniqueIndex('wallet_challenges_nonce_hash_uq').on(t.nonceHash),
    walletIdx: index('wallet_challenges_wallet_idx').on(
      t.network,
      t.walletAddress,
    ),
    expiresIdx: index('wallet_challenges_expires_idx').on(t.expiresAt),
  }),
);

export const userWallets = pgTable(
  'user_wallets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    network: varchar('network', { length: 30 }).notNull(),
    address: text('address').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    isPrimary: boolean('is_primary').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    networkAddressUq: uniqueIndex('user_wallets_network_address_uq').on(
      t.network,
      t.address,
    ),
    userIdx: index('user_wallets_user_idx').on(t.userId),
  }),
);

// =============================================================================
// Reference data
// =============================================================================

export const fiatCurrencies = pgTable('fiat_currencies', {
  code: varchar('code', { length: 3 }).primaryKey(),
  name: varchar('name', { length: 100 }).notNull(),
  symbol: varchar('symbol', { length: 12 }).notNull(),
  decimals: smallint('decimals').notNull(),
  isEnabled: boolean('is_enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const paymentTokens = pgTable(
  'payment_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    network: varchar('network', { length: 30 }).notNull(),
    mintAddress: text('mint_address').notNull(),
    tokenProgram: text('token_program').notNull(),
    symbol: varchar('symbol', { length: 20 }).notNull(),
    name: varchar('name', { length: 100 }).notNull(),
    decimals: smallint('decimals').notNull(),
    isEnabled: boolean('is_enabled').notNull().default(false),
    isStablecoin: boolean('is_stablecoin').notNull().default(false),
    riskStatus: varchar('risk_status', { length: 30 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    identityUq: uniqueIndex('payment_tokens_identity_uq').on(
      t.network,
      t.mintAddress,
      t.tokenProgram,
    ),
  }),
);

// =============================================================================
// Merchants
// =============================================================================

export const merchants = pgTable(
  'merchants',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    name: varchar('name', { length: 255 }).notNull(),
    slug: varchar('slug', { length: 120 }),
    defaultCurrency: varchar('default_currency', { length: 3 }).references(
      () => fiatCurrencies.code,
      { onDelete: 'restrict' },
    ),
    status: varchar('status', { length: 30 }).notNull().default('pending'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    slugUq: uniqueIndex('merchants_slug_uq').on(t.slug),
    userIdx: index('merchants_user_idx').on(t.userId),
    statusIdx: index('merchants_status_idx').on(t.status),
  }),
);

export const merchantWallets = pgTable(
  'merchant_wallets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'restrict' }),
    network: varchar('network', { length: 30 }).notNull(),
    address: text('address').notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }),
    isPrimary: boolean('is_primary').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    networkAddressUq: uniqueIndex('merchant_wallets_network_address_uq').on(
      t.network,
      t.address,
    ),
    merchantIdx: index('merchant_wallets_merchant_idx').on(t.merchantId),
  }),
);

// =============================================================================
// Invoices & payment links
// =============================================================================

export const invoices = pgTable(
  'invoices',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'restrict' }),
    // Fiat amount in minor units. Fits signed BIGINT per DATABASE.md 2.1.
    amountMinor: bigint('amount_minor', { mode: 'bigint' }).notNull(),
    currencyCode: varchar('currency_code', { length: 3 })
      .notNull()
      .references(() => fiatCurrencies.code, { onDelete: 'restrict' }),
    settlementAsset: varchar('settlement_asset', { length: 20 }).notNull(),
    settlementMint: text('settlement_mint').notNull(),
    settlementNetwork: varchar('settlement_network', { length: 30 }).notNull(),
    // AUD-010: snapshot of the merchant settlement wallet at invoice creation.
    // Reconciliation and /prepare must use THIS wallet — never query
    // merchant_wallets.isPrimary dynamically (rotating primary mid-flight
    // would otherwise invalidate legitimate finalized payments).
    // AUD-010: settlement wallet snapshot at invoice creation. NULLABLE for
    // backward compatibility with test fixtures that seed invoices directly
    // (production always populates via createInvoice; read paths throw on
    // null). A future migration will add NOT NULL once fixtures are updated.
    merchantSettlementWallet: text('merchant_settlement_wallet'),
    // NOT NULL per ADR-010 (snapshot at creation). Database.md 8.1 will be
    // corrected to match. NUMERIC(20,0) preserves the full u64 range.
    settlementTargetRaw: numeric('settlement_target_raw', {
      precision: 20,
      scale: 0,
    }).notNull(),
    status: varchar('status', { length: 30 }).notNull().default('draft'),
    description: text('description'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    amountPositive: check(
      'invoices_amount_positive',
      sql`${t.amountMinor} > 0`,
    ),
    targetPositive: check(
      'invoices_settlement_target_positive',
      sql`${t.settlementTargetRaw} > 0`,
    ),
    merchantCreatedIdx: index('invoices_merchant_created_idx').on(
      t.merchantId,
      t.createdAt,
    ),
    merchantStatusIdx: index('invoices_merchant_status_idx').on(
      t.merchantId,
      t.status,
    ),
    statusExpiresIdx: index('invoices_status_expires_idx').on(
      t.status,
      t.expiresAt,
    ),
  }),
);

export const paymentLinks = pgTable(
  'payment_links',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'restrict' }),
    tokenHash: text('token_hash').notNull(),
    status: varchar('status', { length: 30 }).notNull().default('active'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => ({
    // One payment link per invoice per DATABASE.md 18 ("One payment link per invoice").
    // Revocation marks the link unusable but does not permit a second one.
    invoiceUq: uniqueIndex('payment_links_invoice_uq').on(t.invoiceId),
    tokenHashUq: uniqueIndex('payment_links_token_hash_uq').on(t.tokenHash),
  }),
);

// =============================================================================
// Pricing snapshots
// =============================================================================

export const pricingSnapshots = pgTable(
  'pricing_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    baseAsset: varchar('base_asset', { length: 30 }).notNull(),
    quoteCurrency: varchar('quote_currency', { length: 10 }).notNull(),
    rate: numeric('rate', { precision: 30, scale: 12 }).notNull(),
    provider: varchar('provider', { length: 50 }).notNull(),
    providerTimestamp: timestamp('provider_timestamp', { withTimezone: true }),
    retrievedAt: timestamp('retrieved_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    isFallback: boolean('is_fallback').notNull().default(false),
    freshnessStatus: varchar('freshness_status', { length: 30 }).notNull(),
    metadata: jsonb('metadata'),
  },
  (t) => ({
    assetCurrencyTimeIdx: index(
      'pricing_snapshots_asset_currency_time_idx',
    ).on(t.baseAsset, t.quoteCurrency, t.retrievedAt),
    retrievedIdx: index('pricing_snapshots_retrieved_idx').on(t.retrievedAt),
    ratePositive: check(
      'pricing_snapshots_rate_positive',
      sql`${t.rate} > 0`,
    ),
  }),
);

// =============================================================================
// Quotes
// =============================================================================

export const quotes = pgTable(
  'quotes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'restrict' }),
    paymentTokenId: uuid('payment_token_id')
      .notNull()
      .references(() => paymentTokens.id, { onDelete: 'restrict' }),
    // AUD-014: nullable. Direct USDC quotes and swap quotes derive their
    // pricing without a CoinGecko snapshot — the outstanding USDC amount
    // (direct) or Jupiter's ExactOut quote (swap) is the pricing authority.
    // Invoice creation still persists a snapshot via
    // `getUsdcTargetForInvoice`; that is where a fiat→USDC conversion
    // actually occurs, so a snapshot is required there.
    pricingSnapshotId: uuid('pricing_snapshot_id').references(
      () => pricingSnapshots.id,
      { onDelete: 'restrict' },
    ),
    inputAmountRaw: numeric('input_amount_raw', {
      precision: 20,
      scale: 0,
    }).notNull(),
    expectedOutputRaw: numeric('expected_output_raw', {
      precision: 20,
      scale: 0,
    }).notNull(),
    minimumOutputRaw: numeric('minimum_output_raw', {
      precision: 20,
      scale: 0,
    }).notNull(),
    provider: varchar('provider', { length: 50 }),
    providerQuoteId: text('provider_quote_id'),
    // AUD-005: full provider response, preserved verbatim so /prepare never
    // reconstructs a synthetic quote. Jupiter's /swap-instructions endpoint
    // needs the exact response from /quote (including swapMode, priceImpact,
    // ALT addresses, and any route metadata).
    providerQuoteJson: jsonb('provider_quote_json'),
    status: varchar('status', { length: 30 }).notNull().default('active'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    invoiceCreatedIdx: index('quotes_invoice_created_idx').on(
      t.invoiceId,
      t.createdAt,
    ),
    statusExpiresIdx: index('quotes_status_expires_idx').on(
      t.status,
      t.expiresAt,
    ),
    inputPositive: check(
      'quotes_input_amount_positive',
      sql`${t.inputAmountRaw} > 0`,
    ),
    expectedPositive: check(
      'quotes_expected_output_positive',
      sql`${t.expectedOutputRaw} > 0`,
    ),
    minimumPositive: check(
      'quotes_minimum_output_positive',
      sql`${t.minimumOutputRaw} > 0`,
    ),
    minimumLeExpected: check(
      'quotes_minimum_le_expected',
      sql`${t.minimumOutputRaw} <= ${t.expectedOutputRaw}`,
    ),
  }),
);
// =============================================================================
// Payment pipeline
// =============================================================================

export const paymentAttempts = pgTable(
  'payment_attempts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'restrict' }),
    // ADR-010/018: unique quote per attempt (DATABASE.md 10.2).
    quoteId: uuid('quote_id')
      .notNull()
      .references(() => quotes.id, { onDelete: 'restrict' }),
    customerWallet: text('customer_wallet').notNull(),
    paymentTokenId: uuid('payment_token_id')
      .notNull()
      .references(() => paymentTokens.id, { onDelete: 'restrict' }),
    inputAmountRaw: numeric('input_amount_raw', {
      precision: 20,
      scale: 0,
    }).notNull(),
    minimumOutputRaw: numeric('minimum_output_raw', {
      precision: 20,
      scale: 0,
    }).notNull(),
    // No CHECK yet â€” 11-value vocabulary finalised in Phase 7 (ADR-038+).
    status: varchar('status', { length: 40 }).notNull().default('preparing'),
    expiresAt: timestamp('expires_at', { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '30 minutes'`),
    // AUD-001: SHA-256 hex of the compiled message bytes returned by
    // /prepare. /submit rejects any transaction whose message hash does
    // not match. Null until /prepare runs.
    preparedMessageHash: text('prepared_message_hash'),
    preparedAt: timestamp('prepared_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    quoteUq: uniqueIndex('payment_attempts_quote_uq').on(t.quoteId),
    invoiceCreatedIdx: index('payment_attempts_invoice_created_idx').on(
      t.invoiceId,
      t.createdAt,
    ),
    statusCreatedIdx: index('payment_attempts_status_created_idx').on(
      t.status,
      t.createdAt,
    ),
    inputPositive: check(
      'payment_attempts_input_amount_positive',
      sql`${t.inputAmountRaw} > 0`,
    ),
    minOutputPositive: check(
      'payment_attempts_min_output_positive',
      sql`${t.minimumOutputRaw} > 0`,
    ),
    // ADR-018: only one active attempt per invoice. pending_reconciliation
    // is included â€” an uncertain outcome keeps the invoice reserved.
    oneActivePerInvoice: uniqueIndex(
      'payment_attempts_one_active_per_invoice_uq',
    )
      .on(t.invoiceId)
      .where(
        sql`status IN ('preparing', 'awaiting_signature', 'submitted', 'confirming', 'pending_reconciliation')`,
      ),
  }),
);

export const blockchainTransactions = pgTable(
  'blockchain_transactions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Nullable: refund transactions have no payment attempt (DATABASE.md 11.2).
    paymentAttemptId: uuid('payment_attempt_id').references(
      () => paymentAttempts.id,
      { onDelete: 'restrict' },
    ),
    network: varchar('network', { length: 30 }).notNull(),
    signature: text('signature').notNull(),
    transactionType: varchar('transaction_type', { length: 30 }).notNull(),
    status: varchar('status', { length: 30 }).notNull(),
    submittedAt: timestamp('submitted_at', { withTimezone: true }),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }),
    finalizedAt: timestamp('finalized_at', { withTimezone: true }),
    failureReason: text('failure_reason'),
    metadata: jsonb('metadata'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    networkSignatureUq: uniqueIndex(
      'blockchain_transactions_network_signature_uq',
    ).on(t.network, t.signature),
    attemptIdx: index('blockchain_transactions_attempt_idx').on(
      t.paymentAttemptId,
    ),
    statusCreatedIdx: index('blockchain_transactions_status_created_idx').on(
      t.status,
      t.createdAt,
    ),
  }),
);

export const paymentReferences = pgTable(
  'payment_references',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    paymentAttemptId: uuid('payment_attempt_id')
      .notNull()
      .references(() => paymentAttempts.id, { onDelete: 'restrict' }),
    network: varchar('network', { length: 30 }).notNull(),
    referenceAddress: text('reference_address').notNull(),
    referenceType: varchar('reference_type', { length: 30 }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    attemptUq: uniqueIndex('payment_references_attempt_uq').on(
      t.paymentAttemptId,
    ),
    networkReferenceUq: uniqueIndex(
      'payment_references_network_reference_uq',
    ).on(t.network, t.referenceAddress),
  }),
);

export const settlements = pgTable(
  'settlements',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    invoiceId: uuid('invoice_id')
      .notNull()
      .references(() => invoices.id, { onDelete: 'restrict' }),
    paymentAttemptId: uuid('payment_attempt_id')
      .notNull()
      .references(() => paymentAttempts.id, { onDelete: 'restrict' }),
    transactionId: uuid('transaction_id')
      .notNull()
      .references(() => blockchainTransactions.id, { onDelete: 'restrict' }),
    merchantWallet: text('merchant_wallet').notNull(),
    network: varchar('network', { length: 30 }).notNull(),
    settlementMint: text('settlement_mint').notNull(),
    amountRaw: numeric('amount_raw', {
      precision: 20,
      scale: 0,
    }).notNull(),
    outstandingBeforeRaw: numeric('outstanding_before_raw', {
      precision: 20,
      scale: 0,
    }).notNull(),
    surplusRaw: numeric('surplus_raw', { precision: 20, scale: 0 })
      .notNull()
      .default(sql`0`),
    status: varchar('status', { length: 30 }).notNull(),
    verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    // One settlement per blockchain transaction (DATABASE.md 12.1/18).
    transactionUq: uniqueIndex('settlements_transaction_uq').on(
      t.transactionId,
    ),
    invoiceCreatedIdx: index('settlements_invoice_created_idx').on(
      t.invoiceId,
      t.createdAt,
    ),
    attemptIdx: index('settlements_attempt_idx').on(t.paymentAttemptId),
    walletCreatedIdx: index('settlements_wallet_created_idx').on(
      t.merchantWallet,
      t.createdAt,
    ),
    amountPositive: check(
      'settlements_amount_positive',
      sql`${t.amountRaw} > 0`,
    ),
    outstandingNonNegative: check(
      'settlements_outstanding_non_negative',
      sql`${t.outstandingBeforeRaw} >= 0`,
    ),
    surplusNonNegative: check(
      'settlements_surplus_non_negative',
      sql`${t.surplusRaw} >= 0`,
    ),
  }),
);

export const refunds = pgTable(
  'refunds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    settlementId: uuid('settlement_id')
      .notNull()
      .references(() => settlements.id, { onDelete: 'restrict' }),
    merchantId: uuid('merchant_id')
      .notNull()
      .references(() => merchants.id, { onDelete: 'restrict' }),
    destinationWallet: text('destination_wallet').notNull(),
    amountRaw: numeric('amount_raw', {
      precision: 20,
      scale: 0,
    }).notNull(),
    status: varchar('status', { length: 30 }).notNull(),
    authorizedAt: timestamp('authorized_at', { withTimezone: true }),
    transactionId: uuid('transaction_id').references(
      () => blockchainTransactions.id,
      { onDelete: 'restrict' },
    ),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    // AUD-001: SHA-256 hex of the compiled message bytes returned by
    // /refunds/:id/prepare. Rejected at /refunds/:id/submit on mismatch.
    preparedMessageHash: text('prepared_message_hash'),
    preparedAt: timestamp('prepared_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    settlementCreatedIdx: index('refunds_settlement_created_idx').on(
      t.settlementId,
      t.createdAt,
    ),
    merchantCreatedIdx: index('refunds_merchant_created_idx').on(
      t.merchantId,
      t.createdAt,
    ),
    statusCreatedIdx: index('refunds_status_created_idx').on(
      t.status,
      t.createdAt,
    ),
    // Partial: NULL transaction_id (pending refunds) allowed; a real
    // transaction can back at most one refund.
    transactionUq: uniqueIndex('refunds_transaction_uq').on(t.transactionId),
    amountPositive: check('refunds_amount_positive', sql`${t.amountRaw} > 0`),
  }),
);
// =============================================================================
// Operations
// =============================================================================

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    scope: varchar('scope', { length: 150 }).notNull(),
    keyHash: text('key_hash').notNull(),
    requestHash: text('request_hash').notNull(),
    responseStatus: integer('response_status'),
    responseBody: jsonb('response_body'),
    resourceType: varchar('resource_type', { length: 50 }),
    resourceId: uuid('resource_id'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    scopeKeyUq: uniqueIndex('idempotency_keys_scope_key_uq').on(
      t.scope,
      t.keyHash,
    ),
    expiresIdx: index('idempotency_keys_expires_idx').on(t.expiresAt),
  }),
);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    merchantId: uuid('merchant_id').references(() => merchants.id, {
      onDelete: 'set null',
    }),
    userId: uuid('user_id').references(() => users.id, {
      onDelete: 'set null',
    }),
    eventType: varchar('event_type', { length: 100 }).notNull(),
    channel: varchar('channel', { length: 30 }).notNull(),
    recipient: text('recipient').notNull(),
    status: varchar('status', { length: 30 }).notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    lastError: text('last_error'),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    statusCreatedIdx: index('notifications_status_created_idx').on(
      t.status,
      t.createdAt,
    ),
    merchantCreatedIdx: index('notifications_merchant_created_idx').on(
      t.merchantId,
      t.createdAt,
    ),
  }),
);

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventType: varchar('event_type', { length: 100 }).notNull(),
    aggregateType: varchar('aggregate_type', { length: 50 }).notNull(),
    aggregateId: uuid('aggregate_id').notNull(),
    payload: jsonb('payload').notNull(),
    status: varchar('status', { length: 30 }).notNull(),
    attemptCount: integer('attempt_count').notNull().default(0),
    availableAt: timestamp('available_at', { withTimezone: true }).notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    statusAvailableIdx: index('outbox_events_status_available_idx').on(
      t.status,
      t.availableAt,
    ),
    aggregateIdx: index('outbox_events_aggregate_idx').on(
      t.aggregateType,
      t.aggregateId,
    ),
  }),
);

export const auditLogs = pgTable(
  'audit_logs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    actorType: varchar('actor_type', { length: 30 }).notNull(),
    actorId: uuid('actor_id'),
    action: varchar('action', { length: 100 }).notNull(),
    resourceType: varchar('resource_type', { length: 50 }).notNull(),
    resourceId: uuid('resource_id'),
    metadata: jsonb('metadata'),
    ipHash: text('ip_hash'),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    resourceIdx: index('audit_logs_resource_idx').on(
      t.resourceType,
      t.resourceId,
    ),
    actorIdx: index('audit_logs_actor_idx').on(t.actorType, t.actorId),
    createdIdx: index('audit_logs_created_idx').on(t.createdAt),
  }),
);

// =============================================================================
// Payment attempt access tokens (ADR-028)
// =============================================================================

export const paymentAttemptTokens = pgTable(
  'payment_attempt_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    paymentAttemptId: uuid('payment_attempt_id')
      .notNull()
      .references(() => paymentAttempts.id, { onDelete: 'restrict' }),
    tokenHash: text('token_hash').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    attemptUq: uniqueIndex('payment_attempt_tokens_attempt_uq').on(
      t.paymentAttemptId,
    ),
    tokenHashUq: uniqueIndex('payment_attempt_tokens_token_hash_uq').on(
      t.tokenHash,
    ),
    expiresIdx: index('payment_attempt_tokens_expires_idx').on(t.expiresAt),
  }),
);