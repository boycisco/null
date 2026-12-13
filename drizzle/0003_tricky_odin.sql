CREATE TABLE "blockchain_transactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_attempt_id" uuid,
	"network" varchar(30) NOT NULL,
	"signature" text NOT NULL,
	"transaction_type" varchar(30) NOT NULL,
	"status" varchar(30) NOT NULL,
	"submitted_at" timestamp with time zone,
	"confirmed_at" timestamp with time zone,
	"finalized_at" timestamp with time zone,
	"failure_reason" text,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"quote_id" uuid NOT NULL,
	"customer_wallet" text NOT NULL,
	"payment_token_id" uuid NOT NULL,
	"input_amount_raw" numeric(20, 0) NOT NULL,
	"minimum_output_raw" numeric(20, 0) NOT NULL,
	"status" varchar(40) DEFAULT 'preparing' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_attempts_input_amount_positive" CHECK ("payment_attempts"."input_amount_raw" > 0),
	CONSTRAINT "payment_attempts_min_output_positive" CHECK ("payment_attempts"."minimum_output_raw" > 0)
);
--> statement-breakpoint
CREATE TABLE "payment_references" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_attempt_id" uuid NOT NULL,
	"network" varchar(30) NOT NULL,
	"reference_address" text NOT NULL,
	"reference_type" varchar(30) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"settlement_id" uuid NOT NULL,
	"merchant_id" uuid NOT NULL,
	"destination_wallet" text NOT NULL,
	"amount_raw" numeric(20, 0) NOT NULL,
	"status" varchar(30) NOT NULL,
	"authorized_at" timestamp with time zone,
	"transaction_id" uuid,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "refunds_amount_positive" CHECK ("refunds"."amount_raw" > 0)
);
--> statement-breakpoint
CREATE TABLE "settlements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"payment_attempt_id" uuid NOT NULL,
	"transaction_id" uuid NOT NULL,
	"merchant_wallet" text NOT NULL,
	"network" varchar(30) NOT NULL,
	"settlement_mint" text NOT NULL,
	"amount_raw" numeric(20, 0) NOT NULL,
	"outstanding_before_raw" numeric(20, 0) NOT NULL,
	"surplus_raw" numeric(20, 0) DEFAULT 0 NOT NULL,
	"status" varchar(30) NOT NULL,
	"verified_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settlements_amount_positive" CHECK ("settlements"."amount_raw" > 0),
	CONSTRAINT "settlements_outstanding_non_negative" CHECK ("settlements"."outstanding_before_raw" >= 0),
	CONSTRAINT "settlements_surplus_non_negative" CHECK ("settlements"."surplus_raw" >= 0)
);
--> statement-breakpoint
ALTER TABLE "blockchain_transactions" ADD CONSTRAINT "blockchain_transactions_payment_attempt_id_payment_attempts_id_fk" FOREIGN KEY ("payment_attempt_id") REFERENCES "public"."payment_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_quote_id_quotes_id_fk" FOREIGN KEY ("quote_id") REFERENCES "public"."quotes"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_payment_token_id_payment_tokens_id_fk" FOREIGN KEY ("payment_token_id") REFERENCES "public"."payment_tokens"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_references" ADD CONSTRAINT "payment_references_payment_attempt_id_payment_attempts_id_fk" FOREIGN KEY ("payment_attempt_id") REFERENCES "public"."payment_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_settlement_id_settlements_id_fk" FOREIGN KEY ("settlement_id") REFERENCES "public"."settlements"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_transaction_id_blockchain_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."blockchain_transactions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_payment_attempt_id_payment_attempts_id_fk" FOREIGN KEY ("payment_attempt_id") REFERENCES "public"."payment_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlements" ADD CONSTRAINT "settlements_transaction_id_blockchain_transactions_id_fk" FOREIGN KEY ("transaction_id") REFERENCES "public"."blockchain_transactions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "blockchain_transactions_network_signature_uq" ON "blockchain_transactions" USING btree ("network","signature");--> statement-breakpoint
CREATE INDEX "blockchain_transactions_attempt_idx" ON "blockchain_transactions" USING btree ("payment_attempt_id");--> statement-breakpoint
CREATE INDEX "blockchain_transactions_status_created_idx" ON "blockchain_transactions" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_quote_uq" ON "payment_attempts" USING btree ("quote_id");--> statement-breakpoint
CREATE INDEX "payment_attempts_invoice_created_idx" ON "payment_attempts" USING btree ("invoice_id","created_at");--> statement-breakpoint
CREATE INDEX "payment_attempts_status_created_idx" ON "payment_attempts" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_one_active_per_invoice_uq" ON "payment_attempts" USING btree ("invoice_id") WHERE status IN ('preparing', 'awaiting_signature', 'submitted', 'confirming', 'pending_reconciliation');--> statement-breakpoint
CREATE UNIQUE INDEX "payment_references_attempt_uq" ON "payment_references" USING btree ("payment_attempt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_references_network_reference_uq" ON "payment_references" USING btree ("network","reference_address");--> statement-breakpoint
CREATE INDEX "refunds_settlement_created_idx" ON "refunds" USING btree ("settlement_id","created_at");--> statement-breakpoint
CREATE INDEX "refunds_merchant_created_idx" ON "refunds" USING btree ("merchant_id","created_at");--> statement-breakpoint
CREATE INDEX "refunds_status_created_idx" ON "refunds" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "refunds_transaction_uq" ON "refunds" USING btree ("transaction_id");--> statement-breakpoint
CREATE UNIQUE INDEX "settlements_transaction_uq" ON "settlements" USING btree ("transaction_id");--> statement-breakpoint
CREATE INDEX "settlements_invoice_created_idx" ON "settlements" USING btree ("invoice_id","created_at");--> statement-breakpoint
CREATE INDEX "settlements_attempt_idx" ON "settlements" USING btree ("payment_attempt_id");--> statement-breakpoint
CREATE INDEX "settlements_wallet_created_idx" ON "settlements" USING btree ("merchant_wallet","created_at");