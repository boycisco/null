ALTER TABLE "invoices" ADD COLUMN "merchant_settlement_wallet" text;--> statement-breakpoint
UPDATE "invoices" i SET "merchant_settlement_wallet" = s."merchant_wallet" FROM "settlements" s WHERE s."invoice_id" = i."id" AND s."merchant_wallet" IS NOT NULL;--> statement-breakpoint
UPDATE "invoices" i SET "merchant_settlement_wallet" = mw."address" FROM "merchant_wallets" mw WHERE mw."merchant_id" = i."merchant_id" AND mw."is_primary" = true AND i."merchant_settlement_wallet" IS NULL;--> statement-breakpoint
ALTER TABLE "invoices" ALTER COLUMN "merchant_settlement_wallet" SET NOT NULL;