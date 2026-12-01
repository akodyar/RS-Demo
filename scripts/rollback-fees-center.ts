import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config();

/**
 * Safe Rollback Strategy for migration 0036_fees_center_subsystem.sql
 * Drops only the newly added Fees Center subsystem tables in reverse dependency order
 * while preserving all historical core HomeHub tables (users, properties, leases,
 * payment_records, commissions, journal_entries, ledger_lines, owner_settlements, etc.).
 */
export async function rollbackFeesCenterMigration(options?: { dryRun?: boolean }) {
  const statements = [
    `DROP TABLE IF EXISTS "outbox_events" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_policy_change_items" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_policy_change_batches" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_audit_logs" CASCADE;`,
    `DROP TABLE IF EXISTS "financial_mappings" CASCADE;`,
    `DROP TABLE IF EXISTS "settlement_payments" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_settlement_items" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_settlements" CASCADE;`,
    `DROP TABLE IF EXISTS "settlement_batches" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_collection_refunds" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_collection_allocations" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_collections" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_charge_adjustments" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_charge_obligations" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_charges" CASCADE;`,
    `DROP TABLE IF EXISTS "deal_fee_collection_rules" CASCADE;`,
    `DROP TABLE IF EXISTS "deal_fee_allocations" CASCADE;`,
    `DROP TABLE IF EXISTS "deal_fee_terms" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_negotiation_responses" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_negotiation_offers" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_negotiations" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_policy_conditions" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_policy_versions" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_policies" CASCADE;`,
    `DROP TABLE IF EXISTS "fee_types" CASCADE;`,
  ];

  if (options?.dryRun) {
    return { dryRun: true, statementsCount: statements.length, statements };
  }

  const client = new pg.Client({
    connectionString: process.env.DATABASE_URL,
    host: process.env.SQL_HOST,
    port: parseInt(process.env.SQL_PORT || '5432', 10),
    user: process.env.DB_MIGRATION_USER || 'postgres',
    password: process.env.DB_MIGRATION_PASSWORD || 'postgres',
    database: process.env.SQL_DB_NAME || 'homehub_test',
  });

  await client.connect();
  try {
    await client.query('BEGIN');
    for (const stmt of statements) {
      await client.query(stmt);
    }
    await client.query('COMMIT');
    return { success: true, rolledBackTables: statements.length };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    await client.end();
  }
}

if (process.argv[1]?.endsWith('rollback-fees-center.ts')) {
  const dryRun = process.argv.includes('--dry-run');
  rollbackFeesCenterMigration({ dryRun })
    .then((res) => {
      console.log('Rollback result:', res);
      process.exit(0);
    })
    .catch((err) => {
      console.error('Rollback failed:', err);
      process.exit(1);
    });
}

