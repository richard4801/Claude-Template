-- Per-vendor money (owner 2026-12-08). Additive only: existing wallets stay as each member's "unassigned" credit, no money moves.
CREATE TABLE IF NOT EXISTS "money_holds" (
	"ref_id" text NOT NULL,
	"user_id" text NOT NULL,
	"studio_id" text NOT NULL,
	"vendor" text,
	"vendor_tokens" bigint DEFAULT 0 NOT NULL,
	"wallet_tokens" bigint DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "money_holds_ref_id_user_id_pk" PRIMARY KEY("ref_id","user_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "vendor_credits" (
	"user_id" text NOT NULL,
	"studio_id" text NOT NULL,
	"vendor" text NOT NULL,
	"tokens" bigint DEFAULT 0 NOT NULL,
	"held" bigint DEFAULT 0 NOT NULL,
	"cap_per_day" double precision,
	"updated_at" bigint NOT NULL,
	CONSTRAINT "vendor_credits_user_id_vendor_pk" PRIMARY KEY("user_id","vendor")
);
--> statement-breakpoint
ALTER TABLE "ledger" ADD COLUMN IF NOT EXISTS "vendor" text;--> statement-breakpoint
ALTER TABLE "ledger" ADD COLUMN IF NOT EXISTS "estimated" boolean;--> statement-breakpoint
ALTER TABLE "claude_settings" ADD COLUMN IF NOT EXISTS "members_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "claude_settings" ADD COLUMN IF NOT EXISTS "members_model" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vendor_credits_studio_idx" ON "vendor_credits" USING btree ("studio_id");
