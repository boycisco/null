CREATE TABLE "invoices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_id" uuid NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency_code" varchar(3) NOT NULL,
	"settlement_asset" varchar(20) NOT NULL,
	"settlement_mint" text NOT NULL,
	"settlement_target_raw" numeric(20, 0) NOT NULL,
	"status" varchar(30) DEFAULT 'draft' NOT NULL,
	"description" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "invoices_amount_positive" CHECK ("invoices"."amount_minor" > 0),
	CONSTRAINT "invoices_settlement_target_positive" CHECK ("invoices"."settlement_target_raw" > 0)
);
--> statement-breakpoint
CREATE TABLE "payment_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"status" varchar(30) DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "pricing_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"base_asset" varchar(30) NOT NULL,
	"quote_currency" varchar(10) NOT NULL,
	"rate" numeric(30, 12) NOT NULL,
	"provider" varchar(50) NOT NULL,
	"provider_timestamp" timestamp with time zone,
	"retrieved_at" timestamp with time zone DEFAULT now() NOT NULL,
	"is_fallback" boolean DEFAULT false NOT NULL,
	"freshness_status" varchar(30) NOT NULL,
	"metadata" jsonb,
	CONSTRAINT "pricing_snapshots_rate_positive" CHECK ("pricing_snapshots"."rate" > 0)
);
--> statement-breakpoint
CREATE TABLE "quotes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"payment_token_id" uuid NOT NULL,
	"pricing_snapshot_id" uuid NOT NULL,
	"input_amount_raw" numeric(20, 0) NOT NULL,
	"expected_output_raw" numeric(20, 0) NOT NULL,
	"minimum_output_raw" numeric(20, 0) NOT NULL,
	"provider" varchar(50),
	"provider_quote_id" text,
	"status" varchar(30) DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "quotes_input_amount_positive" CHECK ("quotes"."input_amount_raw" > 0),
	CONSTRAINT "quotes_expected_output_positive" CHECK ("quotes"."expected_output_raw" > 0),
	CONSTRAINT "quotes_minimum_output_positive" CHECK ("quotes"."minimum_output_raw" > 0),
	CONSTRAINT "quotes_minimum_le_expected" CHECK ("quotes"."minimum_output_raw" <= "quotes"."expected_output_raw")
);
--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_merchant_id_merchants_id_fk" FOREIGN KEY ("merchant_id") REFERENCES "public"."merchants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_currency_code_fiat_currencies_code_fk" FOREIGN KEY ("currency_code") REFERENCES "public"."fiat_currencies"("code") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_links" ADD CONSTRAINT "payment_links_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_payment_token_id_payment_tokens_id_fk" FOREIGN KEY ("payment_token_id") REFERENCES "public"."payment_tokens"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "quotes" ADD CONSTRAINT "quotes_pricing_snapshot_id_pricing_snapshots_id_fk" FOREIGN KEY ("pricing_snapshot_id") REFERENCES "public"."pricing_snapshots"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invoices_merchant_created_idx" ON "invoices" USING btree ("merchant_id","created_at");--> statement-breakpoint
CREATE INDEX "invoices_merchant_status_idx" ON "invoices" USING btree ("merchant_id","status");--> statement-breakpoint
CREATE INDEX "invoices_status_expires_idx" ON "invoices" USING btree ("status","expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_links_invoice_uq" ON "payment_links" USING btree ("invoice_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_links_token_hash_uq" ON "payment_links" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "pricing_snapshots_asset_currency_time_idx" ON "pricing_snapshots" USING btree ("base_asset","quote_currency","retrieved_at");--> statement-breakpoint
CREATE INDEX "pricing_snapshots_retrieved_idx" ON "pricing_snapshots" USING btree ("retrieved_at");--> statement-breakpoint
CREATE INDEX "quotes_invoice_created_idx" ON "quotes" USING btree ("invoice_id","created_at");--> statement-breakpoint
CREATE INDEX "quotes_status_expires_idx" ON "quotes" USING btree ("status","expires_at");