CREATE TABLE IF NOT EXISTS "fee_types" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL UNIQUE,
	"name" text NOT NULL,
	"description" text,
	"classification" text NOT NULL,
	"default_currency" text DEFAULT 'USD' NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "fee_types_classification_check" CHECK ("classification" IN ('REVENUE', 'PASS_THROUGH', 'LIABILITY', 'DEPOSIT', 'PENALTY', 'REFUNDABLE_CHARGE'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_types_code_idx" ON "fee_types" ("code");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_policies" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"code" text NOT NULL UNIQUE,
	"name" text NOT NULL,
	"description" text,
	"fee_type_id" text NOT NULL REFERENCES "fee_types"("id"),
	"active_version_number" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"min_rate" numeric,
	"default_rate" numeric,
	"max_rate" numeric,
	"min_amount" numeric,
	"max_amount" numeric,
	"allow_negotiation" boolean DEFAULT false NOT NULL,
	"allow_exceptions" boolean DEFAULT false NOT NULL,
	"created_by" text REFERENCES "users"("id"),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_policies_fee_type_idx" ON "fee_policies" ("fee_type_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_policies_status_idx" ON "fee_policies" ("status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_policy_versions" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"policy_id" text NOT NULL REFERENCES "fee_policies"("id") ON DELETE CASCADE,
	"version_number" integer NOT NULL,
	"calculation_method" text NOT NULL,
	"calculation_base" text NOT NULL,
	"frequency" text DEFAULT 'ONCE' NOT NULL,
	"rate" numeric,
	"fixed_amount" numeric,
	"min_amount" numeric,
	"cap_amount" numeric,
	"tiers_config" jsonb,
	"formula_expression" text,
	"currency" text DEFAULT 'USD' NOT NULL,
	"rounding_method" text DEFAULT 'HALF_UP' NOT NULL,
	"default_payer_allocations" jsonb,
	"beneficiary_type" text DEFAULT 'PLATFORM' NOT NULL,
	"effective_from" timestamp DEFAULT now() NOT NULL,
	"effective_to" timestamp,
	"notes" text,
	"created_by" text REFERENCES "users"("id"),
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "fee_policy_versions_method_check" CHECK ("calculation_method" IN ('PERCENTAGE', 'FIXED', 'TIERED', 'CAPPED_PERCENTAGE', 'CONTROLLED_FORMULA')),
	CONSTRAINT "fee_policy_versions_base_check" CHECK ("calculation_base" IN ('MONTHLY_RENT', 'ANNUAL_RENT', 'TOTAL_CONTRACT_VALUE', 'FIRST_MONTH_RENT', 'COLLECTED_AMOUNT', 'OUTSTANDING_AMOUNT', 'UTILITY_AMOUNT', 'FIXED_AMOUNT')),
	CONSTRAINT "fee_policy_versions_freq_check" CHECK ("frequency" IN ('ONCE', 'MONTHLY', 'PER_PAYMENT', 'PER_INSTALLMENT'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "fee_policy_versions_policy_ver_unique" ON "fee_policy_versions" ("policy_id", "version_number");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_policy_conditions" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"policy_version_id" text NOT NULL REFERENCES "fee_policy_versions"("id") ON DELETE CASCADE,
	"field" text NOT NULL,
	"operator" text NOT NULL,
	"value" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_policy_conditions_ver_idx" ON "fee_policy_conditions" ("policy_version_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_negotiations" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deal_id" text NOT NULL,
	"lease_id" text REFERENCES "leases"("id"),
	"property_id" text NOT NULL REFERENCES "properties"("id"),
	"fee_type_id" text NOT NULL REFERENCES "fee_types"("id"),
	"policy_id" text REFERENCES "fee_policies"("id"),
	"agent_user_id" text NOT NULL REFERENCES "users"("id"),
	"owner_user_id" text REFERENCES "users"("id"),
	"company_id" text REFERENCES "organizations"("id"),
	"status" text DEFAULT 'PENDING' NOT NULL,
	"current_offer_id" text,
	"requires_exception_approval" boolean DEFAULT false NOT NULL,
	"exception_reason" text,
	"exception_approved_by" text REFERENCES "users"("id"),
	"exception_approved_at" timestamp,
	"expires_at" timestamp,
	"locked_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "fee_negotiations_status_check" CHECK ("status" IN ('PENDING', 'COUNTER_OFFERED', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'EXCEPTION_REQUIRED'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_negotiations_deal_idx" ON "fee_negotiations" ("deal_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_negotiations_lease_idx" ON "fee_negotiations" ("lease_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_negotiations_property_idx" ON "fee_negotiations" ("property_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_negotiations_agent_idx" ON "fee_negotiations" ("agent_user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_negotiation_offers" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"negotiation_id" text NOT NULL REFERENCES "fee_negotiations"("id") ON DELETE CASCADE,
	"proposer_user_id" text NOT NULL REFERENCES "users"("id"),
	"proposer_role" text NOT NULL,
	"calculation_method" text DEFAULT 'PERCENTAGE' NOT NULL,
	"calculation_base" text DEFAULT 'MONTHLY_RENT' NOT NULL,
	"proposed_rate" numeric,
	"proposed_fixed_amount" numeric,
	"cap_amount" numeric,
	"tiers_config" jsonb,
	"formula_expression" text,
	"frequency" text DEFAULT 'ONCE' NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"payer_allocations" jsonb NOT NULL,
	"notes" text,
	"status" text DEFAULT 'PROPOSED' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_neg_offers_neg_idx" ON "fee_negotiation_offers" ("negotiation_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_negotiation_responses" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"negotiation_id" text NOT NULL REFERENCES "fee_negotiations"("id") ON DELETE CASCADE,
	"offer_id" text NOT NULL REFERENCES "fee_negotiation_offers"("id") ON DELETE CASCADE,
	"responder_user_id" text NOT NULL REFERENCES "users"("id"),
	"responder_role" text NOT NULL,
	"action" text NOT NULL,
	"counter_offer_id" text,
	"reason" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_neg_responses_neg_idx" ON "fee_negotiation_responses" ("negotiation_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "deal_fee_terms" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deal_id" text NOT NULL,
	"lease_id" text REFERENCES "leases"("id"),
	"property_id" text NOT NULL REFERENCES "properties"("id"),
	"fee_type_id" text NOT NULL REFERENCES "fee_types"("id"),
	"policy_id" text REFERENCES "fee_policies"("id"),
	"policy_version_id" text REFERENCES "fee_policy_versions"("id"),
	"negotiation_id" text REFERENCES "fee_negotiations"("id"),
	"calculation_method" text NOT NULL,
	"calculation_base" text NOT NULL,
	"rate" numeric,
	"fixed_amount" numeric,
	"tiers_config" jsonb,
	"cap_amount" numeric,
	"formula_expression" text,
	"frequency" text DEFAULT 'ONCE' NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"rounding_method" text DEFAULT 'HALF_UP' NOT NULL,
	"agreed_payer_type" text DEFAULT 'OWNER' NOT NULL,
	"beneficiary_type" text DEFAULT 'PLATFORM' NOT NULL,
	"beneficiary_user_id" text REFERENCES "users"("id"),
	"beneficiary_organization_id" text REFERENCES "organizations"("id"),
	"authorized_collectors" jsonb DEFAULT '["PLATFORM","AGENT"]'::jsonb NOT NULL,
	"status" text DEFAULT 'AGREED' NOT NULL,
	"calculation_snapshot" jsonb,
	"locked_at" timestamp,
	"locked_by" text REFERENCES "users"("id"),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "deal_fee_terms_status_check" CHECK ("status" IN ('DRAFT', 'AGREED', 'LOCKED', 'AMENDED', 'SUPERSEDED'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deal_fee_terms_deal_idx" ON "deal_fee_terms" ("deal_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deal_fee_terms_lease_idx" ON "deal_fee_terms" ("lease_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deal_fee_terms_property_idx" ON "deal_fee_terms" ("property_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "deal_fee_allocations" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deal_fee_term_id" text NOT NULL REFERENCES "deal_fee_terms"("id") ON DELETE CASCADE,
	"payer_party_type" text NOT NULL,
	"payer_user_id" text REFERENCES "users"("id"),
	"payer_organization_id" text REFERENCES "organizations"("id"),
	"allocation_type" text DEFAULT 'PERCENTAGE' NOT NULL,
	"allocation_value" numeric NOT NULL,
	"calculated_amount" numeric,
	"currency" text DEFAULT 'USD' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deal_fee_allocations_term_idx" ON "deal_fee_allocations" ("deal_fee_term_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "deal_fee_collection_rules" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deal_fee_term_id" text NOT NULL REFERENCES "deal_fee_terms"("id") ON DELETE CASCADE,
	"collector_type" text NOT NULL,
	"collector_user_id" text REFERENCES "users"("id"),
	"collector_organization_id" text REFERENCES "organizations"("id"),
	"can_collect_cash" boolean DEFAULT true NOT NULL,
	"can_collect_digital" boolean DEFAULT true NOT NULL,
	"auto_remit_platform_share" boolean DEFAULT true NOT NULL,
	"max_collection_limit" numeric,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deal_fee_coll_rules_term_idx" ON "deal_fee_collection_rules" ("deal_fee_term_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_charges" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deal_id" text NOT NULL,
	"lease_id" text REFERENCES "leases"("id"),
	"property_id" text NOT NULL REFERENCES "properties"("id"),
	"unit_id" text REFERENCES "units"("id"),
	"fee_type_id" text NOT NULL REFERENCES "fee_types"("id"),
	"deal_fee_term_id" text REFERENCES "deal_fee_terms"("id"),
	"charge_category" text NOT NULL,
	"billing_period" text,
	"description" text NOT NULL,
	"base_amount" numeric NOT NULL,
	"charge_amount" numeric NOT NULL,
	"paid_amount" numeric DEFAULT '0' NOT NULL,
	"outstanding_amount" numeric NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"due_date" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"calculation_snapshot" jsonb,
	"journal_entry_id" text REFERENCES "journal_entries"("id"),
	"idempotency_key" text UNIQUE,
	"created_by" text REFERENCES "users"("id"),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "fee_charges_status_check" CHECK ("status" IN ('PENDING', 'PARTIALLY_PAID', 'PAID', 'OVERDUE', 'WAIVED', 'CANCELLED', 'REVERSED'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_charges_deal_idx" ON "fee_charges" ("deal_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_charges_lease_idx" ON "fee_charges" ("lease_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_charges_property_idx" ON "fee_charges" ("property_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_charges_period_idx" ON "fee_charges" ("lease_id", "billing_period", "fee_type_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_charge_obligations" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"charge_id" text NOT NULL REFERENCES "fee_charges"("id") ON DELETE CASCADE,
	"payer_party_type" text NOT NULL,
	"payer_user_id" text REFERENCES "users"("id"),
	"payer_organization_id" text REFERENCES "organizations"("id"),
	"beneficiary_party_type" text NOT NULL,
	"beneficiary_user_id" text REFERENCES "users"("id"),
	"beneficiary_organization_id" text REFERENCES "organizations"("id"),
	"allocation_type" text DEFAULT 'PERCENTAGE' NOT NULL,
	"allocation_percentage" numeric,
	"obligated_amount" numeric NOT NULL,
	"paid_amount" numeric DEFAULT '0' NOT NULL,
	"outstanding_amount" numeric NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"status" text DEFAULT 'OPEN' NOT NULL,
	"due_date" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_charge_obligations_charge_idx" ON "fee_charge_obligations" ("charge_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_charge_obligations_payer_idx" ON "fee_charge_obligations" ("payer_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_charge_obligations_beneficiary_idx" ON "fee_charge_obligations" ("beneficiary_party_type", "beneficiary_user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_charge_adjustments" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"charge_id" text NOT NULL REFERENCES "fee_charges"("id") ON DELETE CASCADE,
	"obligation_id" text REFERENCES "fee_charge_obligations"("id"),
	"adjustment_type" text NOT NULL,
	"amount" numeric NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"reason" text NOT NULL,
	"journal_entry_id" text REFERENCES "journal_entries"("id"),
	"approved_by" text REFERENCES "users"("id"),
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_charge_adjustments_charge_idx" ON "fee_charge_adjustments" ("charge_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_collections" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deal_id" text NOT NULL,
	"lease_id" text REFERENCES "leases"("id"),
	"property_id" text NOT NULL REFERENCES "properties"("id"),
	"payer_party_type" text NOT NULL,
	"payer_user_id" text REFERENCES "users"("id"),
	"collector_party_type" text NOT NULL,
	"collector_user_id" text REFERENCES "users"("id"),
	"collector_organization_id" text REFERENCES "organizations"("id"),
	"amount" numeric NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"payment_method" text DEFAULT 'CASH' NOT NULL,
	"transaction_reference" text,
	"receipt_number" text NOT NULL UNIQUE,
	"collected_at" timestamp DEFAULT now() NOT NULL,
	"status" text DEFAULT 'CONFIRMED' NOT NULL,
	"journal_entry_id" text REFERENCES "journal_entries"("id"),
	"legacy_payment_record_id" text REFERENCES "payment_records"("id"),
	"idempotency_key" text UNIQUE,
	"notes" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_collections_deal_idx" ON "fee_collections" ("deal_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_collections_lease_idx" ON "fee_collections" ("lease_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_collections_property_idx" ON "fee_collections" ("property_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_collections_collector_idx" ON "fee_collections" ("collector_party_type", "collector_user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_collection_allocations" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"collection_id" text NOT NULL REFERENCES "fee_collections"("id") ON DELETE CASCADE,
	"charge_id" text NOT NULL REFERENCES "fee_charges"("id"),
	"obligation_id" text NOT NULL REFERENCES "fee_charge_obligations"("id"),
	"allocated_amount" numeric NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"platform_entitlement_amount" numeric DEFAULT '0' NOT NULL,
	"agent_entitlement_amount" numeric DEFAULT '0' NOT NULL,
	"owner_entitlement_amount" numeric DEFAULT '0' NOT NULL,
	"provider_entitlement_amount" numeric DEFAULT '0' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_coll_alloc_collection_idx" ON "fee_collection_allocations" ("collection_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_coll_alloc_charge_idx" ON "fee_collection_allocations" ("charge_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_coll_alloc_obligation_idx" ON "fee_collection_allocations" ("obligation_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_collection_refunds" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"collection_id" text NOT NULL REFERENCES "fee_collections"("id"),
	"amount" numeric NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'COMPLETED' NOT NULL,
	"reversal_journal_entry_id" text REFERENCES "journal_entries"("id"),
	"processed_by" text NOT NULL REFERENCES "users"("id"),
	"idempotency_key" text UNIQUE,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_coll_refunds_collection_idx" ON "fee_collection_refunds" ("collection_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "settlement_batches" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_number" text NOT NULL UNIQUE,
	"period_start" text NOT NULL,
	"period_end" text NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"total_amount" numeric DEFAULT '0' NOT NULL,
	"status" text DEFAULT 'DRAFT' NOT NULL,
	"created_by" text REFERENCES "users"("id"),
	"approved_by" text REFERENCES "users"("id"),
	"approved_at" timestamp,
	"completed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_settlements" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" text REFERENCES "settlement_batches"("id"),
	"deal_id" text,
	"lease_id" text REFERENCES "leases"("id"),
	"property_id" text NOT NULL REFERENCES "properties"("id"),
	"beneficiary_party_type" text NOT NULL,
	"beneficiary_user_id" text REFERENCES "users"("id"),
	"beneficiary_organization_id" text REFERENCES "organizations"("id"),
	"gross_collected_amount" numeric DEFAULT '0' NOT NULL,
	"earned_entitlement_amount" numeric DEFAULT '0' NOT NULL,
	"already_held_by_beneficiary_amount" numeric DEFAULT '0' NOT NULL,
	"deductions_amount" numeric DEFAULT '0' NOT NULL,
	"net_payable_amount" numeric DEFAULT '0' NOT NULL,
	"settled_amount" numeric DEFAULT '0' NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"journal_entry_id" text REFERENCES "journal_entries"("id"),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_settlements_property_idx" ON "fee_settlements" ("property_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_settlements_beneficiary_idx" ON "fee_settlements" ("beneficiary_party_type", "beneficiary_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_settlements_status_idx" ON "fee_settlements" ("status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_settlement_items" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"settlement_id" text NOT NULL REFERENCES "fee_settlements"("id") ON DELETE CASCADE,
	"collection_allocation_id" text REFERENCES "fee_collection_allocations"("id"),
	"charge_id" text REFERENCES "fee_charges"("id"),
	"item_type" text NOT NULL,
	"amount" numeric NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"description" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_settlement_items_settlement_idx" ON "fee_settlement_items" ("settlement_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "settlement_payments" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"settlement_id" text NOT NULL REFERENCES "fee_settlements"("id"),
	"amount" numeric NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"payment_method" text DEFAULT 'BANK_TRANSFER' NOT NULL,
	"payment_reference" text,
	"bank_account_number" text,
	"iban" text,
	"status" text DEFAULT 'COMPLETED' NOT NULL,
	"journal_entry_id" text REFERENCES "journal_entries"("id"),
	"processed_by" text REFERENCES "users"("id"),
	"processed_at" timestamp DEFAULT now(),
	"idempotency_key" text UNIQUE,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "settlement_payments_settlement_idx" ON "settlement_payments" ("settlement_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "financial_mappings" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"fee_type_id" text NOT NULL REFERENCES "fee_types"("id"),
	"transaction_event" text NOT NULL,
	"debit_account_code" text NOT NULL,
	"credit_account_code" text NOT NULL,
	"description" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "financial_mappings_fee_event_unique" ON "financial_mappings" ("fee_type_id", "transaction_event");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_audit_logs" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_user_id" text NOT NULL,
	"actor_role" text NOT NULL,
	"action" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"deal_id" text,
	"property_id" text,
	"before_state" jsonb,
	"after_state" jsonb,
	"metadata" jsonb,
	"ip_address" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_audit_logs_entity_idx" ON "fee_audit_logs" ("entity_type", "entity_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_audit_logs_deal_idx" ON "fee_audit_logs" ("deal_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_policy_change_batches" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"fee_policy_id" text NOT NULL REFERENCES "fee_policies"("id"),
	"old_version_id" text REFERENCES "fee_policy_versions"("id"),
	"new_version_id" text NOT NULL REFERENCES "fee_policy_versions"("id"),
	"impact_scope" text NOT NULL,
	"effective_date" text NOT NULL,
	"requires_consent" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'PREVIEWED' NOT NULL,
	"preview_summary" jsonb NOT NULL,
	"initiated_by" text NOT NULL REFERENCES "users"("id"),
	"executed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "fee_policy_change_scope_check" CHECK ("impact_scope" IN ('FUTURE_DEALS_ONLY', 'ALL_ELIGIBLE_ACTIVE_DEALS', 'SELECTED_ACTIVE_DEALS'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_policy_change_batches_policy_idx" ON "fee_policy_change_batches" ("fee_policy_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fee_policy_change_items" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"batch_id" text NOT NULL REFERENCES "fee_policy_change_batches"("id") ON DELETE CASCADE,
	"deal_id" text NOT NULL,
	"lease_id" text REFERENCES "leases"("id"),
	"property_id" text NOT NULL REFERENCES "properties"("id"),
	"deal_fee_term_id" text REFERENCES "deal_fee_terms"("id"),
	"old_rate" numeric,
	"new_rate" numeric,
	"old_commission_amount" numeric NOT NULL,
	"new_commission_amount" numeric NOT NULL,
	"financial_difference" numeric NOT NULL,
	"currency" text DEFAULT 'USD' NOT NULL,
	"consent_required" boolean DEFAULT true NOT NULL,
	"consent_status" text DEFAULT 'PENDING_APPROVAL' NOT NULL,
	"owner_approved_by" text REFERENCES "users"("id"),
	"owner_approved_at" timestamp,
	"tenant_approved_by" text REFERENCES "users"("id"),
	"tenant_approved_at" timestamp,
	"agent_approved_by" text REFERENCES "users"("id"),
	"agent_approved_at" timestamp,
	"amendment_document_id" text,
	"applied_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_policy_change_items_batch_idx" ON "fee_policy_change_items" ("batch_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "fee_policy_change_items_deal_idx" ON "fee_policy_change_items" ("deal_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "outbox_events" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"aggregate_type" text NOT NULL,
	"aggregate_id" text NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"processed_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outbox_events_status_idx" ON "outbox_events" ("status", "created_at");
--> statement-breakpoint
INSERT INTO "chart_of_accounts" ("id", "code", "name", "description", "account_type", "currency", "active", "system_account")
VALUES
  ('coa_1210', '1210', 'Agent Collection Receivable', 'Rent and fee funds collected by agents pending remittance or settlement offset', 'ASSET', 'IQD', true, true),
  ('coa_2020', '2020', 'Agent Commission Payable', 'Accrued commission entitlements payable to real estate agents', 'LIABILITY', 'IQD', true, true),
  ('coa_2030', '2030', 'Utility & Service Provider Payable', 'Pass-through utility, electricity, water, security, and building service payables', 'LIABILITY', 'IQD', true, true),
  ('coa_4013', '4013', 'Contract Processing Fee Revenue', 'Revenue from lease contract processing and administrative fees', 'REVENUE', 'IQD', true, true),
  ('coa_4014', '4014', 'Late Payment Penalty Revenue', 'Revenue from late payment penalties where retained by platform/owner', 'REVENUE', 'IQD', true, true)
ON CONFLICT ("code") DO UPDATE SET
  "name" = EXCLUDED."name",
  "description" = EXCLUDED."description",
  "account_type" = EXCLUDED."account_type",
  "active" = true,
  "system_account" = true,
  "updated_at" = now();
--> statement-breakpoint
INSERT INTO "fee_types" ("id", "code", "name", "description", "classification", "default_currency", "is_active")
VALUES
  ('ft_platform_comm', 'PLATFORM_COMMISSION', 'Platform Commission', 'Platform fee for rental marketplace and transaction processing', 'REVENUE', 'USD', true),
  ('ft_agent_comm', 'AGENT_COMMISSION', 'Agent Commission', 'Brokerage/agent commission for tenant acquisition and deal negotiation', 'LIABILITY', 'USD', true),
  ('ft_mgmt_fee', 'MANAGEMENT_FEE', 'Management Fee', 'Ongoing property management fee', 'REVENUE', 'USD', true),
  ('ft_contract_fee', 'CONTRACT_PROCESSING_FEE', 'Contract Processing Fee', 'Administrative lease contract preparation and registration fee', 'REVENUE', 'USD', true),
  ('ft_rent', 'RENT', 'Rent', 'Contractual base rental charge payable by tenant', 'PASS_THROUGH', 'USD', true),
  ('ft_electricity', 'ELECTRICITY', 'Electricity', 'Monthly electricity utility charge', 'PASS_THROUGH', 'USD', true),
  ('ft_water', 'WATER', 'Water', 'Monthly water utility charge', 'PASS_THROUGH', 'USD', true),
  ('ft_security', 'SECURITY', 'Security', 'Building/compound security service charge', 'PASS_THROUGH', 'USD', true),
  ('ft_maintenance', 'MAINTENANCE', 'Maintenance / Building Services', 'Common area maintenance and building service charge', 'PASS_THROUGH', 'USD', true),
  ('ft_late_penalty', 'LATE_PAYMENT_PENALTY', 'Late Payment Penalty', 'Penalty charge for overdue rental or utility obligations', 'PENALTY', 'USD', true),
  ('ft_deposit', 'DEPOSIT', 'Security Deposit', 'Custodial refundable security deposit', 'DEPOSIT', 'USD', true),
  ('ft_refundable', 'REFUNDABLE_CHARGE', 'Refundable Charge', 'Other provisionally collected refundable charge', 'REFUNDABLE_CHARGE', 'USD', true)
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
INSERT INTO "fee_policies" ("id", "code", "name", "description", "fee_type_id", "active_version_number", "status", "min_rate", "default_rate", "max_rate", "allow_negotiation", "allow_exceptions")
VALUES
  ('fp_platform_std', 'POL_PLATFORM_COMMISSION', 'Standard Platform Commission Policy', 'Default configurable platform commission policy on rental contracts', 'ft_platform_comm', 1, 'ACTIVE', 0.01, 0.03, 0.10, false, true),
  ('fp_agent_std', 'POL_AGENT_COMMISSION', 'Negotiable Agent Commission Policy', 'Agent commission policy supporting negotiation between agent and owner/agency within platform bounds', 'ft_agent_comm', 1, 'ACTIVE', 0.02, 0.06, 0.12, true, true),
  ('fp_mgmt_std', 'POL_MANAGEMENT_FEE', 'Property Management Fee Policy', 'Recurring monthly management fee policy', 'ft_mgmt_fee', 1, 'ACTIVE', 0.02, 0.05, 0.15, true, true),
  ('fp_contract_std', 'POL_CONTRACT_FEE', 'Contract Processing Fee Policy', 'One-time contract processing fee', 'ft_contract_fee', 1, 'ACTIVE', 0, 0, 0, false, false),
  ('fp_late_std', 'POL_LATE_PENALTY', 'Late Payment Penalty Policy', 'Penalty policy for overdue rent obligations', 'ft_late_penalty', 1, 'ACTIVE', 0.01, 0.02, 0.05, false, false)
ON CONFLICT ("code") DO NOTHING;
--> statement-breakpoint
INSERT INTO "fee_policy_versions" ("id", "policy_id", "version_number", "calculation_method", "calculation_base", "frequency", "rate", "fixed_amount", "currency", "rounding_method", "default_payer_allocations", "beneficiary_type", "notes")
VALUES
  ('fpv_platform_v1', 'fp_platform_std', 1, 'PERCENTAGE', 'TOTAL_CONTRACT_VALUE', 'PER_PAYMENT', 0.03, NULL, 'USD', 'HALF_UP', '[{"partyType":"OWNER","allocationType":"PERCENTAGE","value":100}]'::jsonb, 'PLATFORM', 'Initial v1 platform commission policy (3%)'),
  ('fpv_agent_v1', 'fp_agent_std', 1, 'PERCENTAGE', 'TOTAL_CONTRACT_VALUE', 'ONCE', 0.06, NULL, 'USD', 'HALF_UP', '[{"partyType":"OWNER","allocationType":"PERCENTAGE","value":100}]'::jsonb, 'AGENT', 'Initial v1 negotiable agent commission policy (6% default, 2%-12% bounds)'),
  ('fpv_mgmt_v1', 'fp_mgmt_std', 1, 'PERCENTAGE', 'COLLECTED_AMOUNT', 'MONTHLY', 0.05, NULL, 'USD', 'HALF_UP', '[{"partyType":"OWNER","allocationType":"PERCENTAGE","value":100}]'::jsonb, 'PLATFORM', 'Initial v1 management fee policy (5% of collected rent)'),
  ('fpv_contract_v1', 'fp_contract_std', 1, 'FIXED', 'FIXED_AMOUNT', 'ONCE', NULL, 50, 'USD', 'HALF_UP', '[{"partyType":"TENANT","allocationType":"PERCENTAGE","value":50},{"partyType":"OWNER","allocationType":"PERCENTAGE","value":50}]'::jsonb, 'PLATFORM', 'Initial v1 contract processing fee ($50 split)'),
  ('fpv_late_v1', 'fp_late_std', 1, 'CAPPED_PERCENTAGE', 'OUTSTANDING_AMOUNT', 'ONCE', 0.02, NULL, 'USD', 'HALF_UP', '[{"partyType":"TENANT","allocationType":"PERCENTAGE","value":100}]'::jsonb, 'OWNER', 'Initial v1 late payment penalty policy (2%)')
ON CONFLICT ("policy_id", "version_number") DO NOTHING;
--> statement-breakpoint
INSERT INTO "financial_mappings" ("id", "fee_type_id", "transaction_event", "debit_account_code", "credit_account_code", "description")
VALUES
  ('fmap_rent_coll_plat', 'ft_rent', 'COLLECTION_PLATFORM', '1010', '4000', 'Platform collects rent into Operating Cash / Gross Rent Clearing'),
  ('fmap_rent_coll_agent', 'ft_rent', 'COLLECTION_AGENT', '1210', '4000', 'Agent collects rent into Agent Collection Receivable / Gross Rent Clearing'),
  ('fmap_plat_comm_ent', 'ft_platform_comm', 'ENTITLEMENT_ACCRUAL', '4000', '4010', 'Platform commission earned from Gross Clearing to Platform Fee Revenue'),
  ('fmap_agent_comm_ent', 'ft_agent_comm', 'ENTITLEMENT_ACCRUAL', '4000', '2020', 'Agent commission accrued to Agent Commission Payable'),
  ('fmap_mgmt_fee_ent', 'ft_mgmt_fee', 'ENTITLEMENT_ACCRUAL', '4000', '4012', 'Management fee earned to Management Fee Revenue'),
  ('fmap_contract_fee_ent', 'ft_contract_fee', 'ENTITLEMENT_ACCRUAL', '4000', '4013', 'Contract processing fee earned to Contract Processing Fee Revenue'),
  ('fmap_elec_ent', 'ft_electricity', 'ENTITLEMENT_ACCRUAL', '4000', '2030', 'Electricity pass-through accrued to Utility & Service Provider Payable'),
  ('fmap_water_ent', 'ft_water', 'ENTITLEMENT_ACCRUAL', '4000', '2030', 'Water pass-through accrued to Utility & Service Provider Payable'),
  ('fmap_sec_ent', 'ft_security', 'ENTITLEMENT_ACCRUAL', '4000', '2030', 'Security service pass-through accrued to Utility & Service Provider Payable'),
  ('fmap_maint_ent', 'ft_maintenance', 'ENTITLEMENT_ACCRUAL', '4000', '2030', 'Maintenance/building service pass-through accrued to Utility & Service Provider Payable'),
  ('fmap_deposit_coll', 'ft_deposit', 'COLLECTION_PLATFORM', '1010', '2100', 'Security deposit collected into custodial liability'),
  ('fmap_late_pen_ent', 'ft_late_penalty', 'ENTITLEMENT_ACCRUAL', '4000', '4014', 'Late payment penalty accrued')
ON CONFLICT ("fee_type_id", "transaction_event") DO NOTHING;

