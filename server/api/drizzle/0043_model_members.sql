-- Member privacy (owner 2026-11-28): models the owner hands to members (shared use). Additive only: nothing existing changes.
CREATE TABLE IF NOT EXISTS "model_members" (
	"model_id" text NOT NULL,
	"user_id" text NOT NULL,
	"studio_id" text NOT NULL,
	"assigned_by" text,
	"assigned_at" bigint NOT NULL,
	CONSTRAINT "model_members_model_id_user_id_pk" PRIMARY KEY("model_id","user_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "model_members_user_idx" ON "model_members" USING btree ("user_id");
