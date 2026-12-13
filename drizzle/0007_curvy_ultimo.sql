ALTER TABLE "payment_attempts" ADD COLUMN "prepared_message_hash" text;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "prepared_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "prepared_message_hash" text;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "prepared_at" timestamp with time zone;