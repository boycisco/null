CREATE TABLE "payment_attempt_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_attempt_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD COLUMN "expires_at" timestamp with time zone DEFAULT now() + interval '30 minutes' NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_attempt_tokens" ADD CONSTRAINT "payment_attempt_tokens_payment_attempt_id_payment_attempts_id_fk" FOREIGN KEY ("payment_attempt_id") REFERENCES "public"."payment_attempts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempt_tokens_attempt_uq" ON "payment_attempt_tokens" USING btree ("payment_attempt_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempt_tokens_token_hash_uq" ON "payment_attempt_tokens" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "payment_attempt_tokens_expires_idx" ON "payment_attempt_tokens" USING btree ("expires_at");