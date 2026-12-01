import { injectPgliteMock } from './setup-pglite.js';
import { CommissionCalculationEngine, evaluateControlledFormula } from '../src/server/services/fees-center/calculation-engine.js';

let passed = 0, failed = 0;
const ok = (c: boolean, name: string, d = '') => { if (c) { passed++; console.log(`✅ ${name} ${d}`); } else { failed++; console.error(`❌ ${name} ${d}`); } };
const throws = (fn: () => any) => { try { fn(); return false; } catch { return true; } };
const rejects = async (fn: () => Promise<any>, code?: string) => { try { await fn(); return false; } catch (e: any) { return code ? e.code === code : true; } };

async function main() {
  // ---------- Engine ----------
  const base = { frequency: 'ONCE' as const, currency: 'USD', values: { monthlyRent: 1000, contractMonths: 12 } };
  const pct = CommissionCalculationEngine.calculate({ ...base, calculationMethod: 'PERCENTAGE', calculationBase: 'TOTAL_CONTRACT_VALUE', rate: 0.03 });
  ok(pct.result === '360.00', 'ENGINE_PCT_TOTAL', pct.result);
  const agent = CommissionCalculationEngine.calculate({ ...base, calculationMethod: 'PERCENTAGE', calculationBase: 'TOTAL_CONTRACT_VALUE', rate: 0.06 });
  ok(agent.result === '720.00', 'ENGINE_AGENT_6PCT', agent.result);
  ok(CommissionCalculationEngine.calculate({ ...base, calculationMethod: 'PERCENTAGE', calculationBase: 'MONTHLY_RENT', rate: 0.1 }).result === '100.00', 'ENGINE_MONTHLY');
  ok(CommissionCalculationEngine.calculate({ ...base, calculationMethod: 'FIXED', calculationBase: 'FIXED_AMOUNT', fixedAmount: 75 }).result === '75.00', 'ENGINE_FIXED');
  ok(CommissionCalculationEngine.calculate({ ...base, calculationMethod: 'CAPPED_PERCENTAGE', calculationBase: 'TOTAL_CONTRACT_VALUE', rate: 0.06, capAmount: 500 }).result === '500.00', 'ENGINE_CAP');
  const tier = CommissionCalculationEngine.calculate({ ...base, calculationMethod: 'TIERED', calculationBase: 'TOTAL_CONTRACT_VALUE', tiersConfig: [{ minAmount: 0, maxAmount: 6000, rate: 0.05 }, { minAmount: 6000, maxAmount: null, rate: 0.03 }] });
  ok(tier.result === '480.00', 'ENGINE_TIERED', tier.result); // 300 + 180
  ok(CommissionCalculationEngine.calculate({ ...base, calculationMethod: 'CONTROLLED_FORMULA', calculationBase: 'MONTHLY_RENT', formulaExpression: 'min(monthly_rent * 0.5, 400) + 10' }).result === '410.00', 'ENGINE_FORMULA');
  ok(CommissionCalculationEngine.calculate({ calculationMethod: 'PERCENTAGE', calculationBase: 'MONTHLY_RENT', rate: 0.0333, currency: 'IQD', values: { monthlyRent: 1_000_001 } }).result === '33300', 'ENGINE_IQD_ROUNDING');
  ok(CommissionCalculationEngine.calculate({ ...base, calculationMethod: 'PERCENTAGE', calculationBase: 'MONTHLY_RENT', rate: 0.1 + 0.2 }).result === '300.00', 'ENGINE_NO_FLOAT_DRIFT');

  // formula safety
  for (const bad of ['process.exit(1)', 'constructor', '1; DROP TABLE users', 'monthly_rent / 0', 'require("fs")', 'eval(1,2)', 'unknown_var * 2']) {
    ok(throws(() => evaluateControlledFormula(bad, { monthly_rent: 100 })), 'FORMULA_REJECTS', bad);
  }

  // payer allocation
  const split = CommissionCalculationEngine.calculate({ ...base, calculationMethod: 'PERCENTAGE', calculationBase: 'TOTAL_CONTRACT_VALUE', rate: 0.03, payerAllocations: [{ partyType: 'OWNER', allocationType: 'PERCENTAGE', value: 33.33 }, { partyType: 'TENANT', allocationType: 'PERCENTAGE', value: 33.33 }, { partyType: 'AGENT', allocationType: 'PERCENTAGE', value: 33.34 }] });
  const sum = split.payerObligations.reduce((s, p) => s + Math.round(Number(p.obligatedAmount) * 100), 0);
  ok(sum === 36000, 'ALLOC_SUM_EQUALS_FEE', String(sum));
  ok(throws(() => CommissionCalculationEngine.calculate({ ...base, calculationMethod: 'PERCENTAGE', calculationBase: 'MONTHLY_RENT', rate: 0.03, payerAllocations: [{ partyType: 'OWNER', allocationType: 'PERCENTAGE', value: 60 }, { partyType: 'TENANT', allocationType: 'PERCENTAGE', value: 30 }] })), 'ALLOC_PCT_MUST_BE_100');
  ok(throws(() => CommissionCalculationEngine.calculate({ ...base, calculationMethod: 'FIXED', calculationBase: 'FIXED_AMOUNT', fixedAmount: 100, payerAllocations: [{ partyType: 'OWNER', allocationType: 'FIXED', value: 40 }, { partyType: 'TENANT', allocationType: 'FIXED', value: 40 }] })), 'ALLOC_FIXED_MUST_EQUAL');

  // ---------- DB integration ----------
  const pg = await injectPgliteMock();
  const { db } = await import('../src/db/index.js');
  const s = await import('../src/db/schema.js');
  const bc = await import('../src/server/services/fees-center/billing-collections.js');
  const pn = await import('../src/server/services/fees-center/policy-negotiation.js');
  const { eq } = await import('drizzle-orm');

  const mk = async (id: string, roles: string[]) => (await db.insert(s.users).values({ id, email: `${id}@t.test`, firstName: id, lastName: 'T', roles }).returning())[0];
  await mk('u_admin', ['PLATFORM_ADMIN']); await mk('u_owner', ['PROPERTY_OWNER']); await mk('u_tenant', ['TENANT']);
  await mk('u_agent', ['AGENT_BROKER']); await mk('u_other_agent', ['AGENT_BROKER']);
  const [prop] = await db.insert(s.properties).values({ name: 'P', type: 'APARTMENT', currency: 'USD' }).returning();
  await db.insert(s.ownershipRecords).values({ propertyId: prop.id, ownerId: 'u_owner', status: 'VERIFIED' });
  await db.insert(s.agentPropertyAssignments).values({ userId: 'u_agent', propertyId: prop.id, assignedBy: 'u_admin', permissions: ['COLLECT_RENT'] });
  const [lease] = await db.insert(s.leases).values({ propertyId: prop.id, status: 'ACTIVE', startDate: '2026-01-01', endDate: '2027-01-01', rentAmount: '1000', currency: 'USD' }).returning();
  await db.insert(s.leaseTenants).values({ leaseId: lease.id, tenantId: 'u_tenant', isPrimary: true });

  const A = (id: string, roles: string[], org?: string) => ({ id, roles, organizationId: org });
  const admin = A('u_admin', ['PLATFORM_ADMIN']), owner = A('u_owner', ['PROPERTY_OWNER']), tenant = A('u_tenant', ['TENANT']);
  const agent = A('u_agent', ['AGENT_BROKER']), other = A('u_other_agent', ['AGENT_BROKER']);

  // seed data from migration
  const policies = await pn.listPolicies();
  ok(policies.length >= 5, 'MIGRATION_SEEDED_POLICIES', String(policies.length));

  // Negotiation
  const agentPol = policies.find((p) => p.code === 'POL_AGENT_COMMISSION')!;
  ok(await rejects(() => pn.startNegotiation(tenant, lease.id, { proposedRate: 0.05 }), 'FORBIDDEN'), 'NEG_TENANT_CANNOT_PROPOSE');
  ok(await rejects(() => pn.startNegotiation(agent, lease.id, { proposedRate: 0.5 }), 'OUTSIDE_POLICY_LIMITS'), 'NEG_OUTSIDE_LIMITS_BLOCKED');
  const neg: any = await pn.startNegotiation(agent, lease.id, { proposedRate: 0.08, calculationBase: 'TOTAL_CONTRACT_VALUE' });
  ok(neg.status === 'PENDING', 'NEG_STARTED');
  ok(await rejects(() => pn.respondToNegotiation(other, neg.id, { action: 'ACCEPT' }), 'FORBIDDEN'), 'NEG_STRANGER_BLOCKED');
  ok(await rejects(() => pn.respondToNegotiation(agent, neg.id, { action: 'ACCEPT' }), 'NOT_YOUR_TURN'), 'NEG_AGENT_CANNOT_ACCEPT_OWN_OFFER');
  const c1: any = await pn.respondToNegotiation(owner, neg.id, { action: 'COUNTER_OFFER', proposedRate: 0.05 });
  ok(c1.status === 'COUNTER_OFFERED', 'NEG_COUNTER');
  ok(await rejects(() => pn.respondToNegotiation(owner, neg.id, { action: 'ACCEPT' }), 'NOT_YOUR_TURN'), 'NEG_OWNER_CANNOT_ACCEPT_OWN_COUNTER');
  const acc: any = await pn.respondToNegotiation(agent, neg.id, { action: 'ACCEPT' });
  ok(acc.status === 'ACCEPTED' && !!acc.dealFeeTermId, 'NEG_ACCEPTED_ATTACHES_TERMS');
  const hist = await pn.listDealNegotiations(owner, lease.id);
  ok(hist[0].offers.length === 2 && hist[0].responses.length === 2, 'NEG_HISTORY_COMPLETE');

  // Lock
  const lockRes = await bc.onLeaseConfirmed(admin, lease.id);
  ok(lockRes.lockedTerms === 1 && lockRes.chargesCreated === 1, 'LEASE_CONFIRM_LOCKS_AND_CHARGES', JSON.stringify(lockRes));
  const again = await bc.onLeaseConfirmed(admin, lease.id);
  ok(again.chargesCreated === 0, 'LEASE_CONFIRM_IDEMPOTENT');
  ok(await rejects(() => pn.updateDealFeeTerm(admin, acc.dealFeeTermId, { rate: 0.01 }), 'TERMS_LOCKED'), 'LOCKED_TERMS_IMMUTABLE');
  ok(await rejects(() => pn.respondToNegotiation(owner, neg.id, { action: 'COUNTER_OFFER', proposedRate: 0.04 }), 'NEGOTIATION_CLOSED'), 'NEG_CLOSED_AFTER_ACCEPT');
  const [term] = await db.select().from(s.dealFeeTerms).where(eq(s.dealFeeTerms.id, acc.dealFeeTermId));
  ok(term.status === 'LOCKED' && !!term.calculationSnapshot, 'TERM_SNAPSHOT_STORED');

  // Monthly billing: $1,090 example
  const m1: any = await bc.generateMonthlyCharges(admin, lease.id, '2026-11', [
    { feeCode: 'ELECTRICITY', amount: 45 }, { feeCode: 'WATER', amount: 10 }, { feeCode: 'SECURITY', amount: 20 }, { feeCode: 'MAINTENANCE', amount: 15, description: 'Building services' },
  ]);
  ok(m1.created === 5, 'MONTHLY_CHARGES_CREATED', String(m1.created));
  const m2: any = await bc.generateMonthlyCharges(admin, lease.id, '2026-11', [{ feeCode: 'ELECTRICITY', amount: 45 }]);
  ok(m2.created === 0, 'MONTHLY_NO_DUPLICATES');

  // Only the commission charge (owner-paid) shouldn't be collectable from the tenant
  const view0 = await bc.getDealLedgerView(admin, lease.id);
  const tenantOpen = view0.obligations.filter((o) => o.payerUserId === 'u_tenant').reduce((a, o) => a + Number(o.outstandingAmount), 0);
  ok(tenantOpen === 1090, 'TENANT_OWES_1090', String(tenantOpen));

  // Split collection: $700 to agent, $390 to platform
  const noKey = await rejects(() => bc.recordCollection(agent, lease.id, { amount: 700, payerUserId: 'u_tenant' }), 'IDEMPOTENCY_KEY_REQUIRED');
  ok(noKey, 'COLLECT_REQUIRES_IDEMPOTENCY');
  ok(await rejects(() => bc.recordCollection(other, lease.id, { amount: 10, payerUserId: 'u_tenant', idempotencyKey: 'x' }), 'FORBIDDEN'), 'COLLECT_UNASSIGNED_AGENT_BLOCKED');
  ok(await rejects(() => bc.recordCollection(tenant, lease.id, { amount: 10, payerUserId: 'u_tenant', idempotencyKey: 'x' })), 'COLLECT_TENANT_BLOCKED');
  const c700: any = await bc.recordCollection(agent, lease.id, { amount: 700, payerUserId: 'u_tenant', idempotencyKey: 'k1', paymentMethod: 'CASH' });
  ok(c700.collection.collectorPartyType === 'AGENT', 'COLLECT_AGENT_CHANNEL');
  const dup: any = await bc.recordCollection(agent, lease.id, { amount: 700, payerUserId: 'u_tenant', idempotencyKey: 'k1' });
  ok(dup.duplicate && dup.collection.id === c700.collection.id, 'COLLECT_IDEMPOTENT_REPLAY');
  const c390: any = await bc.recordCollection(admin, lease.id, { amount: 390, payerUserId: 'u_tenant', idempotencyKey: 'k2', paymentMethod: 'BANK_TRANSFER' });
  ok(c390.collection.collectorPartyType === 'PLATFORM' && c390.collection.receiptNumber !== c700.collection.receiptNumber, 'COLLECT_PLATFORM_CHANNEL_SEPARATE_RECEIPT');
  ok(await rejects(() => bc.recordCollection(admin, lease.id, { amount: 1, payerUserId: 'u_tenant', idempotencyKey: 'k3' }), 'OVERPAYMENT'), 'COLLECT_OVERPAYMENT_BLOCKED');
  const view1 = await bc.getDealLedgerView(admin, lease.id);
  const left = view1.obligations.filter((o) => o.payerUserId === 'u_tenant').reduce((a, o) => a + Number(o.outstandingAmount), 0);
  ok(left === 0, 'TENANT_BALANCE_ZERO_SAME_OBLIGATIONS', String(left));
  ok(view1.collections.length === 2 && view1.charges.filter((c) => c.chargeCategory !== 'COMMISSION_CHARGE').length === 5, 'NO_DUPLICATE_INVOICES');

  // Ledger balance
  const jes = await db.select().from(s.journalEntries).where(eq(s.journalEntries.propertyId, prop.id));
  const lines = await db.select().from(s.ledgerLines);
  const byJe: Record<string, number> = {};
  for (const l of lines) byJe[l.journalEntryId] = (byJe[l.journalEntryId] ?? 0) + Number(l.debit) - Number(l.credit);
  ok(jes.length >= 2 && Object.values(byJe).every((v) => Math.abs(v) < 0.0001), 'ALL_JOURNALS_BALANCE');

  // Settlement position: money collected by agent is not platform income
  const pos = await bc.getSettlementPositions(admin, { propertyId: prop.id });
  const rentOwner = pos.positions.find((p) => p.beneficiary === 'OWNER');
  ok(!!rentOwner && Number(rentOwner.earned) === 1000, 'OWNER_ENTITLEMENT_1000', rentOwner?.earned);
  const util = pos.positions.find((p) => p.beneficiary === 'UTILITY_PROVIDER');
  ok(!!util && Number(util.earned) === 90, 'UTILITY_ENTITLEMENT_90', util?.earned);
  ok(!pos.positions.find((p) => p.beneficiary === 'PLATFORM' && Number(p.earned) > 0), 'RENT_NOT_PLATFORM_REVENUE');
  ok(await rejects(() => bc.getSettlementPositions(agent, {}), 'FORBIDDEN'), 'POSITIONS_PORTFOLIO_ADMIN_ONLY');

  // Refund reverses
  ok(await rejects(() => bc.refundCollection(agent, c700.collection.id, { reason: 'x' }), 'FORBIDDEN'), 'REFUND_ADMIN_ONLY');
  await bc.refundCollection(admin, c390.collection.id, { reason: 'test refund' });
  const view2 = await bc.getDealLedgerView(admin, lease.id);
  const left2 = view2.obligations.filter((o) => o.payerUserId === 'u_tenant').reduce((a, o) => a + Number(o.outstandingAmount), 0);
  ok(left2 === 390, 'REFUND_RESTORES_OBLIGATION', String(left2));
  ok(await rejects(() => bc.refundCollection(admin, c390.collection.id, { reason: 'again' }), 'ALREADY_REFUNDED'), 'REFUND_ONCE');

  // Move-out
  const mo = await bc.moveOutStatement(admin, lease.id, { damageCharges: 50 });
  ok(mo.totalDue === '440.00' && mo.canCloseAgreement === false, 'MOVEOUT_STATEMENT', JSON.stringify(mo));

  // Policy change: preview doesn't mutate, signed agreement needs consent
  const v2 = await pn.createPolicyVersion(admin, agentPol.id, { calculationMethod: 'PERCENTAGE', calculationBase: 'TOTAL_CONTRACT_VALUE', rate: 0.07, notes: 'raise' });
  ok(v2.versionNumber === 2, 'POLICY_VERSION_IMMUTABLE_APPEND');
  const prev: any = await bc.previewPolicyChange(admin, agentPol.id, { newVersionId: v2.id, impactScope: 'ALL_ELIGIBLE_ACTIVE_DEALS' });
  ok(prev.preview && prev.affectedDeals === 1 && prev.items[0].consentRequired, 'POLICY_PREVIEW_SHOWS_CONSENT');
  const [termStill] = await db.select().from(s.dealFeeTerms).where(eq(s.dealFeeTerms.id, acc.dealFeeTermId));
  ok(termStill.rate === term.rate && termStill.status === 'LOCKED', 'PREVIEW_DOES_NOT_MUTATE');
  ok(await rejects(() => bc.previewPolicyChange(owner, agentPol.id, { newVersionId: v2.id, impactScope: 'ALL_ELIGIBLE_ACTIVE_DEALS' }), 'FORBIDDEN'), 'POLICY_CHANGE_ADMIN_ONLY');
  const exec: any = await bc.previewPolicyChange(admin, agentPol.id, { newVersionId: v2.id, impactScope: 'ALL_ELIGIBLE_ACTIVE_DEALS', execute: true });
  ok(exec.status === 'PENDING_CONSENT', 'POLICY_EXEC_PENDING_CONSENT');
  const [itm] = await db.select().from(s.feePolicyChangeItems);
  const termMid = (await db.select().from(s.dealFeeTerms).where(eq(s.dealFeeTerms.id, acc.dealFeeTermId)))[0];
  ok(termMid.rate === term.rate, 'SIGNED_TERMS_UNCHANGED_BEFORE_CONSENT');
  ok(await rejects(() => bc.approvePolicyChangeItem(other, itm.id), 'FORBIDDEN'), 'AMENDMENT_STRANGER_BLOCKED');
  const a1: any = await bc.approvePolicyChangeItem(owner, itm.id);
  ok(a1.fullyApproved === false, 'AMENDMENT_NEEDS_AGENT');
  const a2: any = await bc.approvePolicyChangeItem(agent, itm.id);
  ok(a2.fullyApproved === true, 'AMENDMENT_FULLY_APPROVED');
  const active = await db.select().from(s.dealFeeTerms).where(eq(s.dealFeeTerms.dealId, lease.id));
  ok(active.some((t) => t.status === 'LOCKED' && Number(t.rate) === 0.07) && active.some((t) => t.status === 'SUPERSEDED'), 'AMENDMENT_APPLIED_WITH_HISTORY');

  // Audit
  const audits = await db.select().from(s.feeAuditLogs);
  ok(audits.length > 10, 'AUDIT_TRAIL_WRITTEN', String(audits.length));

  console.log(`\nFEES CENTER: ${passed} passed, ${failed} failed`);
  await pg.close?.();
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });

