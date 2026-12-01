import crypto from 'node:crypto';
import { db } from '../../../db/index.js';
import {
  feeTypes, feeCharges, feeChargeObligations, feeChargeAdjustments, feeCollections, feeCollectionAllocations,
  feeCollectionRefunds, feeSettlements, feeSettlementItems, settlementPayments, dealFeeTerms, dealFeeAllocations,
  feePolicies, feePolicyVersions, feePolicyChangeBatches, feePolicyChangeItems, journalEntries, ledgerLines,
  leases, leaseTenants, properties, ownershipRecords, agentPropertyAssignments, securityDeposits, outboxEvents,
  notifications,
} from '../../../db/schema.js';
import { and, eq, inArray, asc, sql } from 'drizzle-orm';
import { CommissionCalculationEngine, FixedDecimal } from './calculation-engine.js';
import { Actor, FeesError, auditFee, isFeesAdmin } from './policy-negotiation.js';

const money = (s: string | number | null | undefined) => FixedDecimal.toScaled(s ?? 0);
const fmt = (c: bigint, cur: string) => FixedDecimal.roundToCurrency(c, cur);

async function journal(tx: any, propertyId: string, description: string, refType: string, refId: string, key: string, lines: { account: string; debit?: bigint; credit?: bigint }[], cur: string) {
  const dr = lines.reduce((s, l) => s + (l.debit ?? 0n), 0n);
  const cr = lines.reduce((s, l) => s + (l.credit ?? 0n), 0n);
  if (dr !== cr) throw new FeesError(500, 'UNBALANCED_JOURNAL', 'Journal entry does not balance');
  const [je] = await tx.insert(journalEntries).values({ propertyId, date: new Date().toISOString(), description, referenceType: refType, referenceId: refId, status: 'POSTED', idempotencyKey: key }).returning();
  await tx.insert(ledgerLines).values(lines.filter((l) => (l.debit ?? 0n) + (l.credit ?? 0n) > 0n).map((l) => ({
    journalEntryId: je.id, accountId: l.account, debit: fmt(l.debit ?? 0n, cur), credit: fmt(l.credit ?? 0n, cur), currency: cur,
  })));
  return je;
}

const BENEFICIARY_ACCOUNT: Record<string, Record<string, string>> = {
  PLATFORM: { PLATFORM_COMMISSION: '4010', MANAGEMENT_FEE: '4012', CONTRACT_PROCESSING_FEE: '4013', LATE_PAYMENT_PENALTY: '4014', DEFAULT: '4010' },
  AGENT: { DEFAULT: '2020' },
  OWNER: { DEFAULT: '2010' },
  UTILITY_PROVIDER: { DEFAULT: '2030' },
  VENDOR: { DEFAULT: '2030' },
};
const accountFor = (b: string, feeCode: string, classification: string) =>
  classification === 'DEPOSIT' ? '2100' : (BENEFICIARY_ACCOUNT[b]?.[feeCode] ?? BENEFICIARY_ACCOUNT[b]?.DEFAULT ?? '2010');

// ---------- Access ----------
export async function assertDealAccess(a: Actor, dealId: string, mode: 'VIEW' | 'COLLECT') {
  const [lease] = await db.select().from(leases).where(eq(leases.id, dealId)).limit(1);
  if (!lease) throw new FeesError(404, 'DEAL_NOT_FOUND', 'Deal not found');
  if (lease.rentalFeeTerms) {
    const { access, isAdmin } = await import('../rental-workflow.js');
    const rights = await access(a, lease.propertyId);
    if (isAdmin(a)) return { lease, collectorType: 'PLATFORM' as const };
    if (mode === 'COLLECT' && rights.manage && !rights.assign) return { lease, collectorType: 'AGENT' as const };
    if (mode === 'VIEW' && rights.financial) return { lease, collectorType: rights.assign ? 'OWNER' as const : 'AGENT' as const };
    throw new FeesError(403, 'FORBIDDEN', 'No authority over processing fees for this lease');
  }
  if (isFeesAdmin(a)) return { lease, collectorType: 'PLATFORM' as const };
  const [own] = await db.select().from(ownershipRecords).where(eq(ownershipRecords.propertyId, lease.propertyId)).limit(1);
  const [prop] = await db.select().from(properties).where(eq(properties.id, lease.propertyId)).limit(1);
  const [asg] = await db.select().from(agentPropertyAssignments).where(and(eq(agentPropertyAssignments.userId, a.id), eq(agentPropertyAssignments.propertyId, lease.propertyId), eq(agentPropertyAssignments.status, 'ACTIVE'))).limit(1);
  if (asg) return { lease, collectorType: 'AGENT' as const };
  if (a.organizationId && [own?.companyId, prop?.managedByAgentId, prop?.listedByAgentId].includes(a.organizationId)) return { lease, collectorType: 'COMPANY' as const };
  if (mode === 'VIEW') {
    if (own?.ownerId === a.id) return { lease, collectorType: 'OWNER' as const };
    const [t] = await db.select().from(leaseTenants).where(and(eq(leaseTenants.leaseId, dealId), eq(leaseTenants.tenantId, a.id))).limit(1);
    if (t) return { lease, collectorType: 'TENANT' as const };
  }
  throw new FeesError(403, 'FORBIDDEN', 'No authority over this deal');
}

// ---------- Charges ----------
interface ChargeSpec {
  feeCode: string; category: string; description: string; amount: string | number; period?: string; dueDate: string;
  payers: { partyType: 'OWNER' | 'TENANT' | 'AGENT'; partyId?: string; pct?: number; fixed?: number }[];
  beneficiary: { type: string; userId?: string; orgId?: string }; dealFeeTermId?: string; snapshot?: any; baseAmount?: string | number; sourceRef?: string;
}

export async function createCharge(tx: any, a: Actor, dealId: string, propertyId: string, leaseId: string | null, currency: string, spec: ChargeSpec) {
  const key = spec.sourceRef ? `CHG:${dealId}:${spec.sourceRef}` : `CHG:${dealId}:${spec.feeCode}:${spec.period ?? 'ONE'}:${spec.category}:${spec.dealFeeTermId ?? ''}`;
  const [dup] = await tx.select().from(feeCharges).where(eq(feeCharges.idempotencyKey, key)).limit(1);
  if (dup) return { charge: dup, created: false };
  const [ft] = await tx.select().from(feeTypes).where(eq(feeTypes.code, spec.feeCode)).limit(1);
  if (!ft) throw new FeesError(400, 'FEE_TYPE_NOT_FOUND', spec.feeCode);
  const total = money(spec.amount);
  if (total <= 0n) throw new FeesError(400, 'INVALID_AMOUNT', 'Charge amount must be positive');
  // split obligations; remainder to last payer so sum == charge
  let used = 0n;
  const obl = spec.payers.map((p, i) => {
    let amt: bigint;
    if (i === spec.payers.length - 1) amt = total - used;
    else amt = p.fixed != null ? money(p.fixed) : (total * money((p.pct ?? 100) / 100)) / 1_000_000n;
    amt = money(fmt(amt, currency));
    used += amt;
    return { p, amt };
  });
  if (obl.reduce((s, o) => s + o.amt, 0n) !== total || obl.some((o) => o.amt < 0n)) throw new FeesError(400, 'ALLOCATION_MISMATCH', 'Payer obligations must equal charge amount');
  const [c] = await tx.insert(feeCharges).values({
    dealId, leaseId, propertyId, feeTypeId: ft.id, dealFeeTermId: spec.dealFeeTermId, chargeCategory: spec.category,
    billingPeriod: spec.period, description: spec.description, baseAmount: String(spec.baseAmount ?? spec.amount), chargeAmount: fmt(total, currency),
    outstandingAmount: fmt(total, currency), currency, dueDate: spec.dueDate, calculationSnapshot: spec.snapshot, idempotencyKey: key, createdBy: a.id,
  }).returning();
  for (const o of obl) {
    await tx.insert(feeChargeObligations).values({
      chargeId: c.id, payerPartyType: o.p.partyType, payerUserId: o.p.partyId, beneficiaryPartyType: spec.beneficiary.type,
      beneficiaryUserId: spec.beneficiary.userId, beneficiaryOrganizationId: spec.beneficiary.orgId,
      allocationType: o.p.fixed != null ? 'FIXED' : 'PERCENTAGE', allocationPercentage: o.p.pct != null ? String(o.p.pct) : null,
      obligatedAmount: fmt(o.amt, currency), outstandingAmount: fmt(o.amt, currency), currency, dueDate: spec.dueDate,
    });
  }
  await auditFee(a, 'FEE_CHARGE_CREATED', 'FeeCharge', c.id, { dealId, propertyId, after: c }, tx);
  return { charge: c, created: true };
}

/** Lease confirmation hook: locks terms and creates initial commission/contract charges from the locked snapshot. */
export async function onLeaseConfirmed(a: Actor, leaseId: string) {
  return db.transaction(async (tx) => {
    const [lease] = await tx.select().from(leases).where(eq(leases.id, leaseId)).limit(1);
    if (!lease) throw new FeesError(404, 'DEAL_NOT_FOUND', 'Lease not found');
    if(lease.rentalFeeTerms) throw new FeesError(409,'WORKFLOW_MANAGED','Processing fees are posted by the rental workspace.');
    const { lockDealFeeTerms } = await import('./policy-negotiation.js');
    const locked = await lockDealFeeTerms(a, leaseId, tx);
    const terms = await tx.select().from(dealFeeTerms).where(and(eq(dealFeeTerms.dealId, leaseId), eq(dealFeeTerms.status, 'LOCKED')));
    const created: string[] = [];
    const start = new Date(lease.startDate), end = new Date(lease.endDate);
    const months = Math.max(1, (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth());
    for (const t of terms) {
      if (t.frequency !== 'ONCE') continue;
      const allocs = await tx.select().from(dealFeeAllocations).where(eq(dealFeeAllocations.dealFeeTermId, t.id));
      const calc = CommissionCalculationEngine.calculate({
        calculationMethod: t.calculationMethod as any, calculationBase: t.calculationBase as any, rate: t.rate, fixedAmount: t.fixedAmount,
        capAmount: t.capAmount, tiersConfig: t.tiersConfig as any, formulaExpression: t.formulaExpression, currency: t.currency,
        roundingMethod: t.roundingMethod as any, policyVersion: t.policyVersionId ?? undefined,
        payerAllocations: allocs.map((x: any) => ({ partyType: x.payerPartyType, partyId: x.payerUserId ?? undefined, allocationType: x.allocationType, value: Number(x.allocationValue) })),
        values: { monthlyRent: Number(lease.rentAmount), contractMonths: months },
      });
      await tx.update(dealFeeTerms).set({ calculationSnapshot: calc as any }).where(eq(dealFeeTerms.id, t.id));
      if (Number(calc.result) <= 0) continue;
      const [ft] = await tx.select().from(feeTypes).where(eq(feeTypes.id, t.feeTypeId)).limit(1);
      const r = await createCharge(tx, a, leaseId, lease.propertyId, leaseId, t.currency, {
        feeCode: ft.code, category: 'COMMISSION_CHARGE', description: `${ft.name} (locked terms)`, amount: calc.result, baseAmount: calc.resolvedBaseAmount,
        dueDate: lease.startDate, dealFeeTermId: t.id, snapshot: calc,
        payers: calc.payerObligations.map((p) => ({ partyType: p.partyType, partyId: p.partyId, fixed: Number(p.obligatedAmount) })),
        beneficiary: { type: t.beneficiaryType, userId: t.beneficiaryUserId ?? undefined },
      });
      if (r.created) created.push(r.charge.id);
    }
    await tx.insert(outboxEvents).values({ aggregateType: 'LEASE', aggregateId: leaseId, eventType: 'FEE_TERMS_LOCKED', payload: { locked, created } });
    return { lockedTerms: locked, chargesCreated: created.length };
  });
}

/** Idempotent monthly billing: rent + configured recurring lines (utilities/services/management). */
export async function generateMonthlyCharges(a: Actor, leaseId: string, period: string, extras: { feeCode: string; amount: number | string; description?: string }[] = []) {
  if (!/^\d{4}-\d{2}$/.test(period)) throw new FeesError(400, 'INVALID_PERIOD', 'period must be YYYY-MM');
  const { lease } = await assertDealAccess(a, leaseId, 'COLLECT');
  if (lease.rentalFeeTerms) throw new FeesError(409,'WORKFLOW_MANAGED','Monthly rent and utilities are managed in the rental workspace.');
  return db.transaction(async (tx) => {
    const [t] = await tx.select().from(leaseTenants).where(eq(leaseTenants.leaseId, leaseId)).limit(1);
    if (!t) throw new FeesError(409, 'NO_TENANT', 'Lease has no tenant');
    const [own] = await tx.select().from(ownershipRecords).where(eq(ownershipRecords.propertyId, lease.propertyId)).limit(1);
    const cur = lease.currency || 'USD';
    const due = `${period}-01`;
    const res: any[] = [];
    const rent = await createCharge(tx, a, leaseId, lease.propertyId, leaseId, cur, {
      feeCode: 'RENT', category: 'RECURRING_RENT', description: `Rent ${period}`, amount: lease.rentAmount, period, dueDate: due,
      payers: [{ partyType: 'TENANT', partyId: t.tenantId, pct: 100 }], beneficiary: { type: 'OWNER', userId: own?.ownerId ?? undefined },
    });
    res.push(rent);
    for (const x of extras) {
      const isUtil = ['ELECTRICITY', 'WATER', 'SECURITY', 'MAINTENANCE'].includes(x.feeCode);
      if (!isUtil) throw new FeesError(400, 'INVALID_EXTRA', 'extras limited to ELECTRICITY, WATER, SECURITY, MAINTENANCE');
      res.push(await createCharge(tx, a, leaseId, lease.propertyId, leaseId, cur, {
        feeCode: x.feeCode, category: x.feeCode === 'SECURITY' || x.feeCode === 'MAINTENANCE' ? 'SERVICE_CHARGE' : 'MONTHLY_UTILITY',
        description: x.description || `${x.feeCode} ${period}`, amount: x.amount, period, dueDate: due,
        payers: [{ partyType: 'TENANT', partyId: t.tenantId, pct: 100 }], beneficiary: { type: 'UTILITY_PROVIDER' },
      }));
    }
    // recurring monthly fee terms (e.g. management fee on collected rent is accrued at collection; MONTHLY fixed here)
    const terms = await tx.select().from(dealFeeTerms).where(and(eq(dealFeeTerms.dealId, leaseId), eq(dealFeeTerms.status, 'LOCKED'), eq(dealFeeTerms.frequency, 'MONTHLY')));
    for (const tm of terms.filter((x: any) => x.calculationMethod === 'FIXED' || x.calculationBase !== 'COLLECTED_AMOUNT')) {
      const allocs = await tx.select().from(dealFeeAllocations).where(eq(dealFeeAllocations.dealFeeTermId, tm.id));
      const calc = CommissionCalculationEngine.calculate({
        calculationMethod: tm.calculationMethod as any, calculationBase: tm.calculationBase as any, rate: tm.rate, fixedAmount: tm.fixedAmount,
        capAmount: tm.capAmount, tiersConfig: tm.tiersConfig as any, formulaExpression: tm.formulaExpression, currency: tm.currency,
        payerAllocations: allocs.map((x: any) => ({ partyType: x.payerPartyType, partyId: x.payerUserId ?? undefined, allocationType: x.allocationType, value: Number(x.allocationValue) })),
        values: { monthlyRent: Number(lease.rentAmount), contractMonths: 1 },
      });
      if (Number(calc.result) <= 0) continue;
      const [ft] = await tx.select().from(feeTypes).where(eq(feeTypes.id, tm.feeTypeId)).limit(1);
      res.push(await createCharge(tx, a, leaseId, lease.propertyId, leaseId, tm.currency, {
        feeCode: ft.code, category: 'SERVICE_CHARGE', description: `${ft.name} ${period}`, amount: calc.result, period, dueDate: due, dealFeeTermId: tm.id, snapshot: calc,
        payers: calc.payerObligations.map((p) => ({ partyType: p.partyType, partyId: p.partyId, fixed: Number(p.obligatedAmount) })),
        beneficiary: { type: tm.beneficiaryType, userId: tm.beneficiaryUserId ?? undefined },
      }));
    }
    return { period, created: res.filter((r) => r.created).length, existing: res.filter((r) => !r.created).length, charges: res.map((r) => r.charge) };
  });
}

export async function addManualCharge(a: Actor, dealId: string, b: any) {
  const { lease } = await assertDealAccess(a, dealId, 'COLLECT');
  if (lease.rentalFeeTerms) throw new FeesError(409,'WORKFLOW_MANAGED','Use the rental workspace for service bills.');
  const allowed = ['ELECTRICITY', 'WATER', 'SECURITY', 'MAINTENANCE', 'LATE_PAYMENT_PENALTY', 'REFUNDABLE_CHARGE', 'DEPOSIT'];
  if (!allowed.includes(b.feeCode)) throw new FeesError(400, 'INVALID_FEE_TYPE', 'feeCode not allowed for manual charges');
  const [t] = await db.select().from(leaseTenants).where(eq(leaseTenants.leaseId, dealId)).limit(1);
  return db.transaction(async (tx) => {
    const r = await createCharge(tx, a, dealId, lease.propertyId, dealId, lease.currency || 'USD', {
      feeCode: b.feeCode, category: b.category || 'MANUAL_CHARGE', description: b.description || b.feeCode, amount: b.amount,
      period: b.period ?? `manual-${crypto.randomUUID().slice(0, 8)}`, dueDate: b.dueDate || new Date().toISOString().slice(0, 10),
      payers: [{ partyType: 'TENANT', partyId: t?.tenantId, pct: 100 }], beneficiary: { type: b.beneficiaryType || 'OWNER' },
    });
    return r.charge;
  });
}

export async function getDealLedgerView(a: Actor, dealId: string) {
  await assertDealAccess(a, dealId, 'VIEW');
  const charges = await db.select().from(feeCharges).where(eq(feeCharges.dealId, dealId)).orderBy(asc(feeCharges.dueDate));
  const ids = charges.map((c) => c.id);
  const obligations = ids.length ? await db.select().from(feeChargeObligations).where(inArray(feeChargeObligations.chargeId, ids)) : [];
  const collections = await db.select().from(feeCollections).where(eq(feeCollections.dealId, dealId)).orderBy(asc(feeCollections.collectedAt));
  const outstanding = charges.filter((c) => !['CANCELLED', 'WAIVED', 'REVERSED'].includes(c.status)).reduce((s, c) => s + money(c.outstandingAmount), 0n);
  return { charges, obligations, collections, totalOutstanding: charges[0] ? fmt(outstanding, charges[0].currency) : '0.00' };
}

// ---------- Collections ----------
export async function recordCollection(a: Actor, dealId: string, b: any) {
  const amount = money(b.amount);
  if (amount <= 0n) throw new FeesError(400, 'INVALID_AMOUNT', 'amount must be positive');
  const idem = b.idempotencyKey || null;
  if (!idem) throw new FeesError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'idempotencyKey is required');
  const { lease, collectorType } = await assertDealAccess(a, dealId, 'COLLECT');
  if (collectorType === 'OWNER' || collectorType === 'TENANT') throw new FeesError(403, 'FORBIDDEN', 'Not an authorized collector');
  if (b.collectorType && b.collectorType !== collectorType && !(isFeesAdmin(a) && b.collectorType === 'PLATFORM')) throw new FeesError(403, 'COLLECTOR_MISMATCH', 'Declared collector does not match your authority');
  const key = `${a.id}:${dealId}:${idem}`;
  const [dup] = await db.select().from(feeCollections).where(eq(feeCollections.idempotencyKey, key)).limit(1);
  if (dup) { if(money(dup.amount)!==amount||dup.payerUserId!==b.payerUserId) throw new FeesError(409,'IDEMPOTENCY_CONFLICT','Request key already used for another collection.'); return { collection: dup, duplicate: true }; }
  if (!b.payerUserId) throw new FeesError(400, 'PAYER_REQUIRED', 'payerUserId is required');

  return db.transaction(async (tx) => {
    const cur = lease.currency || 'USD';
    // lock payer's open obligations for this deal (shared underlying obligations, no duplication)
    const rows = await tx.select({ o: feeChargeObligations, c: feeCharges }).from(feeChargeObligations)
      .innerJoin(feeCharges, eq(feeChargeObligations.chargeId, feeCharges.id))
      .where(and(eq(feeCharges.dealId, dealId), eq(feeChargeObligations.payerUserId, b.payerUserId), inArray(feeChargeObligations.status, ['OPEN', 'PARTIALLY_PAID', 'OVERDUE'])))
      .orderBy(asc(feeCharges.dueDate), asc(feeCharges.createdAt)).for('update');
    const targets = b.chargeIds?.length ? rows.filter((r: any) => b.chargeIds.includes(r.c.id)) : rows;
    const totalOpen = targets.reduce((s: bigint, r: any) => s + money(r.o.outstandingAmount), 0n);
    if (amount > totalOpen) throw new FeesError(409, 'OVERPAYMENT', `Amount exceeds outstanding balance (${fmt(totalOpen, cur)})`);
    const receipt = `RCP-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const [col] = await tx.insert(feeCollections).values({
      dealId, leaseId: dealId, propertyId: lease.propertyId, payerPartyType: targets[0]?.o.payerPartyType || 'TENANT', payerUserId: b.payerUserId, collectorPartyType: collectorType,
      collectorUserId: a.id, collectorOrganizationId: a.organizationId ?? null, amount: fmt(amount, cur), currency: cur,
      paymentMethod: b.paymentMethod || 'CASH', transactionReference: b.transactionReference, receiptNumber: receipt, idempotencyKey: key, notes: b.notes,
    }).returning();

    let remaining = amount;
    const credits = new Map<string, bigint>();
    for (const r of targets) {
      if (remaining <= 0n) break;
      const out = money(r.o.outstandingAmount);
      const pay = out < remaining ? out : remaining;
      remaining -= pay;
      const [ft] = await tx.select().from(feeTypes).where(eq(feeTypes.id, r.c.feeTypeId)).limit(1);
      const acct = accountFor(r.o.beneficiaryPartyType, ft.code, ft.classification);
      credits.set(acct, (credits.get(acct) ?? 0n) + pay);
      const ent = { PLATFORM: '0', AGENT: '0', OWNER: '0', UTILITY_PROVIDER: '0' } as Record<string, string>;
      ent[r.o.beneficiaryPartyType === 'VENDOR' ? 'UTILITY_PROVIDER' : r.o.beneficiaryPartyType] = fmt(pay, cur);
      await tx.insert(feeCollectionAllocations).values({
        collectionId: col.id, chargeId: r.c.id, obligationId: r.o.id, allocatedAmount: fmt(pay, cur), currency: cur,
        platformEntitlementAmount: ent.PLATFORM, agentEntitlementAmount: ent.AGENT, ownerEntitlementAmount: ent.OWNER, providerEntitlementAmount: ent.UTILITY_PROVIDER,
      });
      const newOblOut = out - pay;
      await tx.update(feeChargeObligations).set({ paidAmount: fmt(money(r.o.paidAmount) + pay, cur), outstandingAmount: fmt(newOblOut, cur), status: newOblOut === 0n ? 'PAID' : 'PARTIALLY_PAID', updatedAt: new Date() }).where(eq(feeChargeObligations.id, r.o.id));
      const chargeOut = money(r.c.outstandingAmount) - pay;
      await tx.update(feeCharges).set({ paidAmount: fmt(money(r.c.paidAmount) + pay, cur), outstandingAmount: fmt(chargeOut, cur), status: chargeOut === 0n ? 'PAID' : 'PARTIALLY_PAID', updatedAt: new Date() }).where(eq(feeCharges.id, r.c.id));
      r.c.outstandingAmount = fmt(chargeOut, cur); r.c.paidAmount = fmt(money(r.c.paidAmount) + pay, cur);
    }
    const debitAcct = collectorType === 'PLATFORM' ? '1010' : '1210';
    const je = await journal(tx, lease.propertyId, `Collection ${receipt} (${collectorType})`, 'FEE_COLLECTION', col.id, `JE_FEECOLL_${col.id}`, [
      { account: debitAcct, debit: amount },
      ...Array.from(credits.entries()).map(([account, c]) => ({ account, credit: c })),
    ], cur);
    await tx.update(feeCollections).set({ journalEntryId: je.id }).where(eq(feeCollections.id, col.id));
    await auditFee(a, 'FEE_COLLECTION_RECORDED', 'FeeCollection', col.id, { dealId, propertyId: lease.propertyId, after: col, metadata: { collectorType } }, tx);
    await tx.insert(outboxEvents).values({ aggregateType: 'FEE_COLLECTION', aggregateId: col.id, eventType: 'FEE_COLLECTED', payload: { dealId, amount: col.amount, receipt } });
    return { collection: { ...col, journalEntryId: je.id }, duplicate: false };
  });
}

export async function refundCollection(a: Actor, collectionId: string, b: any) {
  if (!isFeesAdmin(a)) throw new FeesError(403, 'FORBIDDEN', 'Refunds require finance authority');
  if (!b.reason) throw new FeesError(400, 'REASON_REQUIRED', 'reason is required');
  return db.transaction(async (tx) => {
    const [col] = await tx.select().from(feeCollections).where(eq(feeCollections.id, collectionId)).limit(1).for('update');
    if (!col) throw new FeesError(404, 'NOT_FOUND', 'Collection not found');
    if (col.status === 'REFUNDED') throw new FeesError(409, 'ALREADY_REFUNDED', 'Already refunded');
    const key = `REFUND:${collectionId}`;
    const cur = col.currency;
    const allocs = await tx.select({ al: feeCollectionAllocations, c: feeCharges, o: feeChargeObligations }).from(feeCollectionAllocations)
      .innerJoin(feeCharges, eq(feeCollectionAllocations.chargeId, feeCharges.id)).innerJoin(feeChargeObligations, eq(feeCollectionAllocations.obligationId, feeChargeObligations.id))
      .where(eq(feeCollectionAllocations.collectionId, collectionId));
    const credits = new Map<string, bigint>();
    for (const r of allocs) {
      const pay = money(r.al.allocatedAmount);
      const [ft] = await tx.select().from(feeTypes).where(eq(feeTypes.id, r.c.feeTypeId)).limit(1);
      const acct = accountFor(r.o.beneficiaryPartyType, ft.code, ft.classification);
      credits.set(acct, (credits.get(acct) ?? 0n) + pay);
      const no = money(r.o.outstandingAmount) + pay, np = money(r.o.paidAmount) - pay;
      await tx.update(feeChargeObligations).set({ outstandingAmount: fmt(no, cur), paidAmount: fmt(np, cur), status: np === 0n ? 'OPEN' : 'PARTIALLY_PAID', updatedAt: new Date() }).where(eq(feeChargeObligations.id, r.o.id));
      const nco = money(r.c.outstandingAmount) + pay, ncp = money(r.c.paidAmount) - pay;
      await tx.update(feeCharges).set({ outstandingAmount: fmt(nco, cur), paidAmount: fmt(ncp, cur), status: ncp === 0n ? 'PENDING' : 'PARTIALLY_PAID', updatedAt: new Date() }).where(eq(feeCharges.id, r.c.id));
    }
    const credit = col.collectorPartyType === 'PLATFORM' ? '1010' : '1210';
    const je = await journal(tx, col.propertyId, `Refund of ${col.receiptNumber}: ${b.reason}`, 'FEE_COLLECTION_REFUND', collectionId, `JE_${key}`, [
      ...Array.from(credits.entries()).map(([account, c]) => ({ account, debit: c })), { account: credit, credit: money(col.amount) },
    ], cur);
    const [rf] = await tx.insert(feeCollectionRefunds).values({ collectionId, amount: col.amount, currency: cur, reason: b.reason, reversalJournalEntryId: je.id, processedBy: a.id, idempotencyKey: key }).returning();
    await tx.update(feeCollections).set({ status: 'REFUNDED', updatedAt: new Date() }).where(eq(feeCollections.id, collectionId));
    await auditFee(a, 'FEE_COLLECTION_REFUNDED', 'FeeCollection', collectionId, { dealId: col.dealId, propertyId: col.propertyId, metadata: { reason: b.reason } }, tx);
    return rf;
  });
}

// ---------- Settlement position ----------
/** Position per beneficiary: earned (from allocations) vs held by collector vs already settled. */
export async function getSettlementPositions(a: Actor, filter: { propertyId?: string; dealId?: string }) {
  if (!isFeesAdmin(a)) {
    if (!filter.dealId) throw new FeesError(403, 'FORBIDDEN', 'Finance authority required for portfolio-wide positions');
    await assertDealAccess(a, filter.dealId, 'COLLECT');
  }
  const conds: any[] = [eq(feeCollections.status, 'CONFIRMED')];
  if (filter.propertyId) conds.push(eq(feeCollections.propertyId, filter.propertyId));
  if (filter.dealId) conds.push(eq(feeCollections.dealId, filter.dealId));
  const rows = await db.select({ col: feeCollections, al: feeCollectionAllocations }).from(feeCollectionAllocations)
    .innerJoin(feeCollections, eq(feeCollectionAllocations.collectionId, feeCollections.id)).where(and(...conds));
  const pos: Record<string, { earned: bigint; heldByAgent: bigint; heldByPlatform: bigint }> = {};
  const add = (k: string) => (pos[k] ??= { earned: 0n, heldByAgent: 0n, heldByPlatform: 0n });
  let cur = 'USD';
  for (const { col, al } of rows) {
    cur = col.currency;
    const parts: [string, string][] = [['PLATFORM', al.platformEntitlementAmount], ['AGENT', al.agentEntitlementAmount], ['OWNER', al.ownerEntitlementAmount], ['UTILITY_PROVIDER', al.providerEntitlementAmount]];
    for (const [k, v] of parts) {
      const m = money(v); if (m === 0n) continue;
      add(k).earned += m;
      if (col.collectorPartyType === 'PLATFORM') add(k).heldByPlatform += m; else add(k).heldByAgent += m;
    }
  }
  const settlements = await db.select().from(feeSettlements).where(filter.propertyId ? eq(feeSettlements.propertyId, filter.propertyId) : sql`true`);
  const settled: Record<string, bigint> = {};
  for (const s of settlements) settled[s.beneficiaryPartyType] = (settled[s.beneficiaryPartyType] ?? 0n) + money(s.settledAmount);
  return {
    currency: cur,
    positions: Object.entries(pos).map(([beneficiary, p]) => {
      const s = settled[beneficiary] ?? 0n;
      // Amount the beneficiary already physically holds (collected by itself) does not need to be paid out.
      const selfHeld = beneficiary === 'PLATFORM' ? p.heldByPlatform : beneficiary === 'AGENT' ? p.heldByAgent : 0n;
      return {
        beneficiary, earned: fmt(p.earned, cur), alreadyHeldByBeneficiary: fmt(selfHeld, cur),
        collectedByPlatformOnTheirBehalf: fmt(beneficiary === 'PLATFORM' ? 0n : p.heldByPlatform, cur),
        collectedByAgentOnTheirBehalf: fmt(beneficiary === 'AGENT' ? 0n : p.heldByAgent, cur),
        settled: fmt(s, cur), netPayable: fmt(p.earned - selfHeld - s, cur),
      };
    }),
  };
}

export async function createSettlement(a: Actor, b: any) {
  if (!isFeesAdmin(a)) throw new FeesError(403, 'FORBIDDEN', 'Finance authority required');
  const { propertyId, beneficiaryPartyType, beneficiaryUserId } = b;
  if (!propertyId || !beneficiaryPartyType) throw new FeesError(400, 'VALIDATION_ERROR', 'propertyId and beneficiaryPartyType required');
  const view = await getSettlementPositions(a, { propertyId });
  const p = view.positions.find((x) => x.beneficiary === beneficiaryPartyType);
  if (!p || money(p.netPayable) <= 0n) throw new FeesError(409, 'NOTHING_PAYABLE', 'No payable balance for beneficiary');
  return db.transaction(async (tx) => {
    const [s] = await tx.insert(feeSettlements).values({
      propertyId, beneficiaryPartyType, beneficiaryUserId, grossCollectedAmount: p.earned, earnedEntitlementAmount: p.earned,
      alreadyHeldByBeneficiaryAmount: p.alreadyHeldByBeneficiary, deductionsAmount: p.settled, netPayableAmount: p.netPayable, currency: view.currency, status: 'APPROVED',
    }).returning();
    await tx.insert(feeSettlementItems).values({ settlementId: s.id, itemType: 'ENTITLEMENT', amount: p.earned, currency: view.currency, description: 'Earned entitlement' });
    await auditFee(a, 'FEE_SETTLEMENT_CREATED', 'FeeSettlement', s.id, { propertyId, after: s }, tx);
    return s;
  });
}

export async function paySettlement(a: Actor, id: string, b: any) {
  if (!isFeesAdmin(a)) throw new FeesError(403, 'FORBIDDEN', 'Finance authority required');
  if (!b.paymentReference || !b.idempotencyKey) throw new FeesError(400, 'VALIDATION_ERROR', 'paymentReference and idempotencyKey required');
  return db.transaction(async (tx) => {
    const [s] = await tx.select().from(feeSettlements).where(eq(feeSettlements.id, id)).limit(1).for('update');
    if (!s) throw new FeesError(404, 'NOT_FOUND', 'Settlement not found');
    const [dup] = await tx.select().from(settlementPayments).where(eq(settlementPayments.idempotencyKey, b.idempotencyKey)).limit(1);
    if (dup) return dup;
    const cur = s.currency;
    const amt = b.amount != null ? money(b.amount) : money(s.netPayableAmount) - money(s.settledAmount);
    if (amt <= 0n || amt > money(s.netPayableAmount) - money(s.settledAmount)) throw new FeesError(409, 'INVALID_PAYMENT', 'Payment exceeds payable balance');
    const liab = accountFor(s.beneficiaryPartyType, 'DEFAULT', 'REVENUE');
    // Revenue beneficiary (platform) is "settled" by remitting from agent receivable to cash; liabilities are paid out of cash.
    const lines = s.beneficiaryPartyType === 'PLATFORM'
      ? [{ account: '1010', debit: amt }, { account: '1210', credit: amt }]
      : [{ account: liab, debit: amt }, { account: '1010', credit: amt }];
    const je = await journal(tx, s.propertyId, `Settlement payment ${s.beneficiaryPartyType}`, 'FEE_SETTLEMENT_PAYMENT', id, `JE_SETPAY_${b.idempotencyKey}`, lines, cur);
    const [pay] = await tx.insert(settlementPayments).values({ settlementId: id, amount: fmt(amt, cur), currency: cur, paymentMethod: b.paymentMethod || 'BANK_TRANSFER', paymentReference: b.paymentReference, journalEntryId: je.id, processedBy: a.id, idempotencyKey: b.idempotencyKey }).returning();
    const settled = money(s.settledAmount) + amt;
    await tx.update(feeSettlements).set({ settledAmount: fmt(settled, cur), status: settled === money(s.netPayableAmount) ? 'PAID' : 'PARTIALLY_PAID', updatedAt: new Date() }).where(eq(feeSettlements.id, id));
    await auditFee(a, 'FEE_SETTLEMENT_PAID', 'FeeSettlement', id, { propertyId: s.propertyId, after: pay }, tx);
    return pay;
  });
}

// ---------- Move-out ----------
export async function moveOutStatement(a: Actor, leaseId: string, b: any = {}) {
  const { lease } = await assertDealAccess(a, leaseId, 'VIEW');
  const cur = lease.currency || 'USD';
  const charges = await db.select().from(feeCharges).where(eq(feeCharges.leaseId, leaseId));
  const open = charges.filter((c) => ['PENDING', 'PARTIALLY_PAID', 'OVERDUE'].includes(c.status));
  const unpaid = open.reduce((s, c) => s + money(c.outstandingAmount), 0n);
  const [dep] = await db.select().from(securityDeposits).where(eq(securityDeposits.leaseId, leaseId)).limit(1);
  const held = dep ? money(dep.recordedAmount) - money(dep.releasedAmount) : 0n;
  const damage = money(b.damageCharges ?? 0);
  const finalUtilities = money(b.finalUtilityCharges ?? 0);
  const totalDue = unpaid + damage + finalUtilities;
  const offset = totalDue < held ? totalDue : held;
  return {
    leaseId, currency: cur, outstandingCharges: fmt(unpaid, cur), damageCharges: fmt(damage, cur), finalUtilityCharges: fmt(finalUtilities, cur),
    totalDue: fmt(totalDue, cur), depositHeld: fmt(held, cur), depositApplied: fmt(offset, cur),
    tenantStillOwes: fmt(totalDue - offset, cur), refundableDepositBalance: fmt(held - offset, cur),
    canCloseAgreement: totalDue - offset === 0n, openCharges: open.map((c) => ({ id: c.id, description: c.description, outstanding: c.outstandingAmount })),
    statementOnly: true,
  };
}

// ---------- Policy change management ----------
export async function previewPolicyChange(a: Actor, policyId: string, b: any) {
  if (!isFeesAdmin(a)) throw new FeesError(403, 'FORBIDDEN', 'Administrator required');
  const scope = b.impactScope;
  if (!['FUTURE_DEALS_ONLY', 'ALL_ELIGIBLE_ACTIVE_DEALS', 'SELECTED_ACTIVE_DEALS'].includes(scope)) throw new FeesError(400, 'INVALID_SCOPE', 'invalid impactScope');
  const [p] = await db.select().from(feePolicies).where(eq(feePolicies.id, policyId)).limit(1);
  if (!p) throw new FeesError(404, 'NOT_FOUND', 'Policy not found');
  const newVerId = b.newVersionId;
  const [nv] = await db.select().from(feePolicyVersions).where(and(eq(feePolicyVersions.id, newVerId), eq(feePolicyVersions.policyId, policyId))).limit(1);
  if (!nv) throw new FeesError(400, 'VERSION_REQUIRED', 'newVersionId must reference a version of this policy');
  const effectiveDate = b.effectiveDate || new Date().toISOString().slice(0, 10);
  let items: any[] = [];
  if (scope !== 'FUTURE_DEALS_ONLY') {
    let terms = await db.select().from(dealFeeTerms).where(and(eq(dealFeeTerms.policyId, policyId), inArray(dealFeeTerms.status, ['AGREED', 'LOCKED'])));
    if (scope === 'SELECTED_ACTIVE_DEALS') {
      if (!Array.isArray(b.dealIds) || !b.dealIds.length) throw new FeesError(400, 'DEALS_REQUIRED', 'dealIds required');
      terms = terms.filter((t) => b.dealIds.includes(t.dealId));
    }
    for (const t of terms) {
      const [lease] = await db.select().from(leases).where(eq(leases.id, t.dealId)).limit(1);
      if (!lease || !['ACTIVE', 'EXPIRING', 'PENDING_SIGNATURE'].includes(lease.status)) continue;
      const start = new Date(lease.startDate), end = new Date(lease.endDate);
      const vals = { monthlyRent: Number(lease.rentAmount), contractMonths: Math.max(1, (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth()) };
      const mk = (m: any) => CommissionCalculationEngine.calculate({ calculationMethod: m.calculationMethod, calculationBase: m.calculationBase, rate: m.rate, fixedAmount: m.fixedAmount, capAmount: m.capAmount, tiersConfig: m.tiersConfig, formulaExpression: m.formulaExpression, currency: m.currency, values: vals });
      const o = mk(t), n = mk(nv);
      const diff = money(n.result) - money(o.result);
      items.push({ dealId: t.dealId, leaseId: t.leaseId, propertyId: t.propertyId, dealFeeTermId: t.id, oldRate: t.rate, newRate: nv.rate, oldCommissionAmount: o.result, newCommissionAmount: n.result, financialDifference: fmt(diff, t.currency), currency: t.currency, consentRequired: t.status === 'LOCKED' });
    }
  }
  const requiresConsent = items.some((i) => i.consentRequired);
  const summary = {
    policy: p.code, impactScope: scope, effectiveDate, affectedDeals: items.length,
    totalFinancialDifference: items.reduce((s, i) => s + money(i.financialDifference), 0n).toString(),
    requiredApprovals: requiresConsent ? ['OWNER', 'TENANT_IF_PAYER', 'AGENT_IF_BENEFICIARY'] : [],
    note: 'Signed (LOCKED) rental terms are never changed silently; an amendment requiring party consent is generated.',
    items,
  };
  if (b.execute !== true) return { preview: true, ...summary };
  return db.transaction(async (tx) => {
    const [batch] = await tx.insert(feePolicyChangeBatches).values({
      policyId, newVersionId: nv.id, impactScope: scope, effectiveDate, requiresConsent, previewSummary: summary as any, initiatedBy: a.id,
      status: scope === 'FUTURE_DEALS_ONLY' ? 'APPLIED' : requiresConsent ? 'PENDING_CONSENT' : 'APPLIED', executedAt: new Date(),
    }).returning();
    if (scope === 'FUTURE_DEALS_ONLY') {
      await tx.update(feePolicies).set({ activeVersionNumber: nv.versionNumber, updatedAt: new Date() }).where(eq(feePolicies.id, policyId));
    }
    for (const i of items) {
      const [it] = await tx.insert(feePolicyChangeItems).values({ batchId: batch.id, ...i, consentStatus: i.consentRequired ? 'PENDING_APPROVAL' : 'NOT_REQUIRED' }).returning();
      if (!i.consentRequired) {
        await applyTermChange(tx, it.id, nv);
      } else {
        const [lease] = await tx.select().from(leases).where(eq(leases.id, i.dealId)).limit(1);
        const [own] = await tx.select().from(ownershipRecords).where(eq(ownershipRecords.propertyId, lease.propertyId)).limit(1);
        if (own?.ownerId) await tx.insert(notifications).values({ userId: own.ownerId, category: 'FEES', title: 'Fee amendment awaiting approval', message: 'A fee policy change requires your consent for a signed agreement.', sourceDomain: 'FEES_CENTER', entityType: 'FEE_POLICY_CHANGE_ITEM', entityId: it.id });
      }
    }
    await auditFee(a, 'FEE_POLICY_CHANGE_EXECUTED', 'FeePolicyChangeBatch', batch.id, { after: { scope, affected: items.length } }, tx);
    return { preview: false, batchId: batch.id, status: batch.status, ...summary };
  });
}

async function applyTermChange(tx: any, itemId: string, nv: any) {
  const [it] = await tx.select().from(feePolicyChangeItems).where(eq(feePolicyChangeItems.id, itemId)).limit(1);
  const [old] = await tx.select().from(dealFeeTerms).where(eq(dealFeeTerms.id, it.dealFeeTermId)).limit(1);
  await tx.update(dealFeeTerms).set({ status: 'SUPERSEDED', updatedAt: new Date() }).where(eq(dealFeeTerms.id, old.id));
  const { id, createdAt, updatedAt, ...rest } = old;
  const [nt] = await tx.insert(dealFeeTerms).values({ ...rest, policyVersionId: nv.id, calculationMethod: nv.calculationMethod, calculationBase: nv.calculationBase, rate: nv.rate, fixedAmount: nv.fixedAmount, capAmount: nv.capAmount, tiersConfig: nv.tiersConfig, formulaExpression: nv.formulaExpression, status: old.status === 'LOCKED' ? 'LOCKED' : 'AGREED' }).returning();
  const allocs = await tx.select().from(dealFeeAllocations).where(eq(dealFeeAllocations.dealFeeTermId, old.id));
  for (const al of allocs) { const { id: _i, createdAt: _c, ...r } = al; await tx.insert(dealFeeAllocations).values({ ...r, dealFeeTermId: nt.id }); }
  await tx.update(feePolicyChangeItems).set({ appliedAt: new Date(), updatedAt: new Date() }).where(eq(feePolicyChangeItems.id, itemId));
}

/** Consent: owner (always), tenant if payer, agent if beneficiary. Applies only when all required approvals recorded. */
export async function approvePolicyChangeItem(a: Actor, itemId: string) {
  return db.transaction(async (tx) => {
    const [it] = await tx.select().from(feePolicyChangeItems).where(eq(feePolicyChangeItems.id, itemId)).limit(1).for('update');
    if (!it) throw new FeesError(404, 'NOT_FOUND', 'Item not found');
    if (it.appliedAt) throw new FeesError(409, 'ALREADY_APPLIED', 'Already applied');
    const [term] = await tx.select().from(dealFeeTerms).where(eq(dealFeeTerms.id, it.dealFeeTermId!)).limit(1);
    const [own] = await tx.select().from(ownershipRecords).where(eq(ownershipRecords.propertyId, it.propertyId)).limit(1);
    const allocs = await tx.select().from(dealFeeAllocations).where(eq(dealFeeAllocations.dealFeeTermId, term.id));
    const [lt] = await tx.select().from(leaseTenants).where(eq(leaseTenants.leaseId, it.dealId)).limit(1);
    const patch: any = {};
    if (own?.ownerId === a.id) patch.ownerApprovedBy = a.id, patch.ownerApprovedAt = new Date();
    else if (lt?.tenantId === a.id) patch.tenantApprovedBy = a.id, patch.tenantApprovedAt = new Date();
    else if (term.beneficiaryUserId === a.id) patch.agentApprovedBy = a.id, patch.agentApprovedAt = new Date();
    else throw new FeesError(403, 'FORBIDDEN', 'You are not a party to this agreement');
    const m = { ...it, ...patch };
    const needTenant = allocs.some((x: any) => x.payerPartyType === 'TENANT');
    const needAgent = term.beneficiaryType === 'AGENT' || allocs.some((x: any) => x.payerPartyType === 'AGENT');
    const ok = !!m.ownerApprovedAt && (!needTenant || !!m.tenantApprovedAt) && (!needAgent || !!m.agentApprovedAt);
    await tx.update(feePolicyChangeItems).set({ ...patch, consentStatus: ok ? 'APPROVED' : 'PENDING_APPROVAL', updatedAt: new Date() }).where(eq(feePolicyChangeItems.id, itemId));
    if (ok) {
      const [batch] = await tx.select().from(feePolicyChangeBatches).where(eq(feePolicyChangeBatches.id, it.batchId)).limit(1);
      const [nv] = await tx.select().from(feePolicyVersions).where(eq(feePolicyVersions.id, batch.newVersionId)).limit(1);
      await applyTermChange(tx, itemId, nv);
    }
    await auditFee(a, 'FEE_AMENDMENT_APPROVED', 'FeePolicyChangeItem', itemId, { dealId: it.dealId, propertyId: it.propertyId, metadata: { fullyApproved: ok } }, tx);
    return { itemId, fullyApproved: ok };
  });
}

export async function feesReport(a: Actor) {
  if (!isFeesAdmin(a)) throw new FeesError(403, 'FORBIDDEN', 'Finance authority required');
  const [r] = await db.select({
    charged: sql<string>`COALESCE(SUM(CAST(${feeCharges.chargeAmount} AS NUMERIC)),0)`,
    outstanding: sql<string>`COALESCE(SUM(CAST(${feeCharges.outstandingAmount} AS NUMERIC)),0)`,
  }).from(feeCharges).where(sql`${feeCharges.status} NOT IN ('CANCELLED','WAIVED','REVERSED')`);
  const byCollector = await db.select({
    collector: feeCollections.collectorPartyType, total: sql<string>`COALESCE(SUM(CAST(${feeCollections.amount} AS NUMERIC)),0)`, n: sql<number>`count(*)`,
  }).from(feeCollections).where(eq(feeCollections.status, 'CONFIRMED')).groupBy(feeCollections.collectorPartyType);
  return { totals: r, collectionsByCollector: byCollector, positions: await getSettlementPositions(a, {}) };
}

