-- Additive: existing properties, rental contracts and financial records are preserved.
ALTER TABLE properties ADD COLUMN IF NOT EXISTS rental_roles jsonb;
--> statement-breakpoint
ALTER TABLE leases ADD COLUMN IF NOT EXISTS rental_fee_terms jsonb;
--> statement-breakpoint
INSERT INTO fee_types (id, code, name, classification, default_currency, is_active)
VALUES ('ft_rental_payment_processing', 'RENT_PAYMENT_PROCESSING', 'Rent payment processing', 'REVENUE', 'IQD', true),
       ('ft_service_payment_processing', 'SERVICE_PAYMENT_PROCESSING', 'Service payment processing', 'REVENUE', 'IQD', true)
ON CONFLICT (code) DO NOTHING;

--> statement-breakpoint
-- Restore the idempotency table dropped by migration 0034; safe on installations that already restored it.
CREATE TABLE IF NOT EXISTS "idempotency_records" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"scope" text NOT NULL,
	"user_id" text NOT NULL,
	"request_hash" text NOT NULL,
	"resource_id" text,
	"response_status" integer DEFAULT 201 NOT NULL,
	"response_body" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now(),
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "idempotency_records" ADD CONSTRAINT "idempotency_records_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "idempotency_records_user_scope_key_unique" ON "idempotency_records" ("user_id", "scope", "key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idempotency_records_expires_at_idx" ON "idempotency_records" ("expires_at");
