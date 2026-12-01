import { db } from '../../../db/index.js';
import {
  feeTypes, feePolicies, feePolicyVersions, feeNegotiations, feeNegotiationOffers,
  feeNegotiationResponses, dealFeeTerms, dealFeeAllocations, dealFeeCollectionRules,
  feeAuditLogs, outboxEvents, notifications, leases, properties, ownershipRecords,
} from '../../../db/schema.js';
import { and, desc, eq } from 'drizzle-orm';
import { CommissionCalculationEngine, PayerAllocationRule } from './calculation-engine.js';

export class FeesError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export interface Actor { id: string; roles: string[]; organizationId?: string | null; ip?: string }

const ADMIN_ROLES = ['SUPER_ADMIN', 'PLATFORM_ADMIN', 'FINANCE_ADMIN'];
export const isFeesAdmin = (a: Actor) => a.roles.some((r) => ADMIN_ROLES.includes(r));

export async function auditFee(
  a: Actor, action: string, entityType: string, entityId: string,
  extra: { dealId?: string; propertyId?: string; before?: any; after?: any; metadata?: any } = {},
  tx: any = db,
) {
  await tx.insert(feeAuditLogs).values({
    actorUserId: a.id, actorRole: a.roles[0] || 'UNKNOWN', action, entityType, entityId,
    dealId: extra.dealId, propertyId: extra.propertyId, beforeState: extra.before,
    afterState: extra.after, metadata: extra.metadata, ipAddress: a.ip,
  });
}

// ---------------- Policies ----------------
export async function listPolicies() {
  return db.select().from(feePolicies).orderBy(desc(feePolicies.createdAt));
}

export async function getPolicy(id: string) {
  const [p] = await db.select().from(feePolicies).where(eq(feePolicies.id, id)).limit(1);
  if (!p) throw new FeesError(404, 'POLICY_NOT_FOUND', 'Fee policy not found');
  const versions = await db.select().from(feePolicyVersions)
    .where(eq(feePolicyVersions.policyId, id)).orderBy(desc(feePolicyVersions.versionNumber));
  return { ...p, versions };
}

function validateVersionBody(b: any) {
  const out: any = {
    calculationMethod: b.calculationMethod, calculationBase: b.calculationBase,
    frequency: b.frequency || 'ONCE', rate: b.rate ?? null, fixedAmount: b.fixedAmount ?? null,
    minAmount: b.minAmount ?? null, capAmount: b.capAmount ?? null, tiersConfig: b.tiersConfig ?? null,
    formulaExpression: b.formulaExpression ?? null, currency: (b.currency || 'USD').toUpperCase(),
    roundingMethod: b.roundingMethod || 'HALF_UP', defaultPayerAllocations: b.defaultPayerAllocations ?? null,
    beneficiaryType: b.beneficiaryType || 'PLATFORM', notes: b.notes ?? null,
    effectiveFrom: b.effectiveFrom ? new Date(b.effectiveFrom) : new Date(),
  };
  // Backend validation via a dry-run calculation (also validates formula safely)
  try {
    CommissionCalculationEngine.calculate({
      calculationMethod: out.calculationMethod, calculationBase: out.calculationBase,
      frequency: out.frequency, rate: out.rate, fixedAmount: out.fixedAmount, minAmount: out.minAmount,
      capAmount: out.capAmount, tiersConfig: out.tiersConfig, formulaExpression: out.formulaExpression,
      currency: out.currency, roundingMethod: out.roundingMethod,
      payerAllocations: out.defaultPayerAllocations || undefined,
      values: { monthlyRent: 1000, collectedAmount: 1000, outstandingAmount: 1000, utilityAmount: 100, fixedAmount: Number(out.fixedAmount ?? 0), contractMonths: 12 },
    });
  } catch (e: any) {
    throw new FeesError(400, 'INVALID_POLICY_VERSION', e.message);
  }
  return out;
}

export async function createPolicy(a: Actor, b: any) {
  if (!b.code || !b.name || !b.feeTypeCode) throw new FeesError(400, 'VALIDATION_ERROR', 'code, name and feeTypeCode are required');
  const [ft] = await db.select().from(feeTypes).where(eq(feeTypes.code, b.feeTypeCode)).limit(1);
  if (!ft) throw new FeesError(400, 'FEE_TYPE_NOT_FOUND', 'Unknown fee type');
  const v = validateVersionBody(b);
  for (const k of ['minRate', 'defaultRate', 'maxRate']) {
    if (b[k] != null && (Number(b[k]) < 0 || Number(b[k]) > 1)) throw new FeesError(400, 'VALIDATION_ERROR', `${k} must be a ratio between 0 and 1`);
  }
  if (b.minRate != null && b.maxRate != null && Number(b.minRate) > Number(b.maxRate)) throw new FeesError(400, 'VALIDATION_ERROR', 'minRate cannot exceed maxRate');
  return db.transaction(async (tx) => {
    const [p] = await tx.insert(feePolicies).values({
      code: b.code, name: b.name, description: b.description, feeTypeId: ft.id, activeVersionNumber: 1,
      minRate: b.minRate != null ? String(b.minRate) : null, defaultRate: b.defaultRate != null ? String(b.defaultRate) : null,
      maxRate: b.maxRate != null ? String(b.maxRate) : null, allowNegotiation: !!b.allowNegotiation,
      allowExceptions: !!b.allowExceptions, createdBy: a.id,
    }).returning();
    const [ver] = await tx.insert(feePolicyVersions).values({
      policyId: p.id, versionNumber: 1, ...v,
      rate: v.rate != null ? String(v.rate) : null, fixedAmount: v.fixedAmount != null ? String(v.fixedAmount) : null,
      minAmount: v.minAmount != null ? String(v.minAmount) : null, capAmount: v.capAmount != null ? String(v.capAmount) : null,
      createdBy: a.id,
    }).returning();
    await auditFee(a, 'FEE_POLICY_CREATED', 'FeePolicy', p.id, { after: { policy: p, version: ver } }, tx);
    return { ...p, versions: [ver] };
  });
}

/** Immutable versioning: creates a new version row; never mutates old ones. */
export async function createPolicyVersion(a: Actor, policyId: string, b: any) {
  const v = validateVersionBody(b);
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(feePolicies).where(eq(feePolicies.id, policyId)).limit(1).for('update');
    if (!p) throw new FeesError(404, 'POLICY_NOT_FOUND', 'Fee policy not found');
    const next = p.activeVersionNumber + 1;
    const [ver] = await tx.insert(feePolicyVersions).values({
      policyId, versionNumber: next, ...v,
      rate: v.rate != null ? String(v.rate) : null, fixedAmount: v.fixedAmount != null ? String(v.fixedAmount) : null,
      minAmount: v.minAmount != null ? String(v.minAmount) : null, capAmount: v.capAmount != null ? String(v.capAmount) : null,
      createdBy: a.id,
    }).returning();
    await auditFee(a, 'FEE_POLICY_VERSION_CREATED', 'FeePolicyVersion', ver.id, { after: ver, metadata: { policyId } }, tx);
    // NOTE: activeVersionNumber is advanced only for FUTURE deals; existing deal terms keep their pinned version.
    await tx.update(feePolicies).set({ activeVersionNumber: next, updatedAt: new Date() }).where(eq(feePolicies.id, policyId));
    return ver;
  });
}

export async function listPolicyVersions(policyId: string) {
  return (await getPolicy(policyId)).versions;
}

// ---------------- Negotiation ----------------
async function resolveDealContext(dealId: string) {
  // A "deal" is the rental lease (lease id == deal id).
  const [lease] = await db.select().from(leases).where(eq(leases.id, dealId)).limit(1);
  if (!lease) throw new FeesError(404, 'DEAL_NOT_FOUND', 'Deal (lease) not found');
  const [own] = await db.select().from(ownershipRecords).where(eq(ownershipRecords.propertyId, lease.propertyId)).limit(1);
  const [prop] = await db.select().from(properties).where(eq(properties.id, lease.propertyId)).limit(1);
  return { lease, ownerUserId: own?.ownerId ?? null, companyId: own?.companyId ?? prop?.managedByAgentId ?? null };
}

function canRespondAsOwnerSide(a: Actor, n: { ownerUserId: string | null; companyId: string | null }) {
  return isFeesAdmin(a) || a.id === n.ownerUserId || (!!n.companyId && a.organizationId === n.companyId);
}

function validateOfferAgainstPolicy(policy: any, o: any, allowException: boolean) {
  let needsException = false;
  if (o.calculationMethod === 'PERCENTAGE' || o.calculationMethod === 'CAPPED_PERCENTAGE') {
    const r = Number(o.proposedRate);
    if (!Number.isFinite(r) || r < 0 || r > 1) throw new FeesError(400, 'INVALID_RATE', 'proposedRate must be a ratio between 0 and 1');
    if (policy.minRate != null && r < Number(policy.minRate) || policy.maxRate != null && r > Number(policy.maxRate)) {
      needsException = true;
    }
  }
  if (needsException && !(policy.allowExceptions && allowException)) {
    throw new FeesError(422, 'OUTSIDE_POLICY_LIMITS', `Rate must be within ${policy.minRate}–${policy.maxRate}`);
  }
  return needsException;
}

export async function startNegotiation(a: Actor, dealId: string, b: any) {
  const ctx = await resolveDealContext(dealId);
  if (ctx.lease.rentalFeeTerms) throw new FeesError(409,'WORKFLOW_MANAGED','Use agreed rental workspace contract terms.');
  const agentOk = a.roles.some((r) => ['AGENT_BROKER', 'AGENT'].includes(r)) || isFeesAdmin(a);
  if (!agentOk) throw new FeesError(403, 'FORBIDDEN', 'Only agents can propose agent commission');
  const [ft] = await db.select().from(feeTypes).where(eq(feeTypes.code, 'AGENT_COMMISSION')).limit(1);
  const [policy] = await db.select().from(feePolicies).where(eq(feePolicies.feeTypeId, ft.id)).limit(1);
  if (!policy || !policy.allowNegotiation) throw new FeesError(409, 'NEGOTIATION_NOT_ALLOWED', 'Negotiation is not enabled for this fee policy');
  const [existing] = await db.select().from(feeNegotiations).where(and(eq(feeNegotiations.dealId, dealId), eq(feeNegotiations.feeTypeId, ft.id))).limit(1);
  if (existing && ['PENDING', 'COUNTER_OFFERED', 'ACCEPTED', 'EXCEPTION_REQUIRED'].includes(existing.status)) {
    throw new FeesError(409, 'NEGOTIATION_EXISTS', 'An active negotiation already exists for this deal');
  }
  const exception = validateOfferAgainstPolicy(policy, { calculationMethod: b.calculationMethod || 'PERCENTAGE', proposedRate: b.proposedRate }, !!b.requestException);
  const allocs: PayerAllocationRule[] = b.payerAllocations || [{ partyType: 'OWNER', allocationType: 'PERCENTAGE', value: 100 }];
  // validate allocations sum
  CommissionCalculationEngine.calculate({
    calculationMethod: b.calculationMethod || 'PERCENTAGE', calculationBase: b.calculationBase || 'TOTAL_CONTRACT_VALUE',
    rate: b.proposedRate, fixedAmount: b.proposedFixedAmount, capAmount: b.capAmount, tiersConfig: b.tiersConfig,
    formulaExpression: b.formulaExpression, currency: b.currency || ctx.lease.currency || 'USD', payerAllocations: allocs,
    values: { monthlyRent: Number(ctx.lease.rentAmount), contractMonths: 12 },
  });
  return db.transaction(async (tx) => {
    const [n] = await tx.insert(feeNegotiations).values({
      dealId, leaseId: ctx.lease.id, propertyId: ctx.lease.propertyId, feeTypeId: ft.id, policyId: policy.id,
      agentUserId: a.id, ownerUserId: ctx.ownerUserId, companyId: ctx.companyId,
      status: exception ? 'EXCEPTION_REQUIRED' : 'PENDING', requiresExceptionApproval: exception,
      exceptionReason: exception ? b.exceptionReason || 'Outside policy limits' : null,
      expiresAt: new Date(Date.now() + 14 * 86400000),
    }).returning();
    const [o] = await tx.insert(feeNegotiationOffers).values({
      negotiationId: n.id, proposerUserId: a.id, proposerRole: 'AGENT',
      calculationMethod: b.calculationMethod || 'PERCENTAGE', calculationBase: b.calculationBase || 'TOTAL_CONTRACT_VALUE',
      proposedRate: b.proposedRate != null ? String(b.proposedRate) : null,
      proposedFixedAmount: b.proposedFixedAmount != null ? String(b.proposedFixedAmount) : null,
      capAmount: b.capAmount != null ? String(b.capAmount) : null, tiersConfig: b.tiersConfig,
      formulaExpression: b.formulaExpression, frequency: b.frequency || 'ONCE',
      currency: (b.currency || ctx.lease.currency || 'USD').toUpperCase(), payerAllocations: allocs, notes: b.notes,
    }).returning();
    await tx.update(feeNegotiations).set({ currentOfferId: o.id }).where(eq(feeNegotiations.id, n.id));
    if (ctx.ownerUserId) {
      await tx.insert(notifications).values({
        userId: ctx.ownerUserId, category: 'FEES', title: 'Agent commission proposal',
        message: 'An agent proposed commission terms for your rental deal.', sourceDomain: 'FEES_CENTER',
        entityType: 'FEE_NEGOTIATION', entityId: n.id, propertyId: ctx.lease.propertyId,
      });
    }
    await tx.insert(outboxEvents).values({ aggregateType: 'FEE_NEGOTIATION', aggregateId: n.id, eventType: 'FEE_NEGOTIATION_STARTED', payload: { dealId, offerId: o.id } });
    await auditFee(a, 'FEE_NEGOTIATION_STARTED', 'FeeNegotiation', n.id, { dealId, propertyId: ctx.lease.propertyId, after: { n, o } }, tx);
    return { ...n, currentOfferId: o.id, offers: [o] };
  });
}

export async function loadNegotiation(a: Actor, id: string) {
  const [n] = await db.select().from(feeNegotiations).where(eq(feeNegotiations.id, id)).limit(1);
  if (!n) throw new FeesError(404, 'NEGOTIATION_NOT_FOUND', 'Negotiation not found');
  const party = a.id === n.agentUserId || canRespondAsOwnerSide(a, n);
  if (!party) throw new FeesError(403, 'FORBIDDEN', 'Not a participant in this negotiation');
  return n;
}

export async function listDealNegotiations(a: Actor, dealId: string) {
  const rows = await db.select().from(feeNegotiations).where(eq(feeNegotiations.dealId, dealId));
  const visible = rows.filter((n) => a.id === n.agentUserId || canRespondAsOwnerSide(a, n));
  const out = [];
  for (const n of visible) {
    const offers = await db.select().from(feeNegotiationOffers).where(eq(feeNegotiationOffers.negotiationId, n.id)).orderBy(feeNegotiationOffers.createdAt);
    const responses = await db.select().from(feeNegotiationResponses).where(eq(feeNegotiationResponses.negotiationId, n.id)).orderBy(feeNegotiationResponses.createdAt);
    out.push({ ...n, offers, responses });
  }
  return out;
}

/** action: COUNTER_OFFER | ACCEPT | REJECT | CANCEL | APPROVE_EXCEPTION | REJECT_EXCEPTION */
export async function respondToNegotiation(a: Actor, id: string, b: any) {
  return db.transaction(async (tx) => {
    const [n] = await tx.select().from(feeNegotiations).where(eq(feeNegotiations.id, id)).limit(1).for('update');
    if (!n) throw new FeesError(404, 'NEGOTIATION_NOT_FOUND', 'Negotiation not found');
    const isAgent = a.id === n.agentUserId;
    const isOwnerSide = canRespondAsOwnerSide(a, n);
    if (!isAgent && !isOwnerSide) throw new FeesError(403, 'FORBIDDEN', 'Not a participant');
    if (n.lockedAt) throw new FeesError(409, 'TERMS_LOCKED', 'Fee terms are locked');
    if (['ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED'].includes(n.status)) throw new FeesError(409, 'NEGOTIATION_CLOSED', `Negotiation is ${n.status}`);
    if (n.expiresAt && n.expiresAt < new Date()) {
      await tx.update(feeNegotiations).set({ status: 'EXPIRED', updatedAt: new Date() }).where(eq(feeNegotiations.id, id));
      throw new FeesError(409, 'NEGOTIATION_EXPIRED', 'Negotiation expired');
    }
    const [cur] = await tx.select().from(feeNegotiationOffers).where(eq(feeNegotiationOffers.id, n.currentOfferId!)).limit(1);
    const action = String(b.action || 'COUNTER_OFFER').toUpperCase();
    const role = isFeesAdmin(a) ? 'ADMIN' : isAgent ? 'AGENT' : 'OWNER';
    const setStatus = async (status: string, extra: any = {}) =>
      tx.update(feeNegotiations).set({ status, updatedAt: new Date(), ...extra }).where(eq(feeNegotiations.id, id));
    const respond = async (act: string, counterOfferId?: string) => {
      const [r] = await tx.insert(feeNegotiationResponses).values({ negotiationId: id, offerId: cur.id, responderUserId: a.id, responderRole: role, action: act, counterOfferId, reason: b.reason }).returning();
      await auditFee(a, `FEE_NEGOTIATION_${act}`, 'FeeNegotiation', id, { dealId: n.dealId, propertyId: n.propertyId, metadata: { offerId: cur.id, reason: b.reason } }, tx);
      return r;
    };

    if (action === 'CANCEL') {
      if (!isAgent && !isFeesAdmin(a)) throw new FeesError(403, 'FORBIDDEN', 'Only the proposing agent can cancel');
      await respond('CANCEL'); await setStatus('CANCELLED'); return { status: 'CANCELLED' };
    }
    if (action === 'APPROVE_EXCEPTION' || action === 'REJECT_EXCEPTION') {
      if (!isFeesAdmin(a)) throw new FeesError(403, 'FORBIDDEN', 'Only platform administrators decide exceptions');
      if (n.status !== 'EXCEPTION_REQUIRED') throw new FeesError(409, 'NO_EXCEPTION_PENDING', 'No exception pending');
      await respond(action);
      if (action === 'APPROVE_EXCEPTION') await setStatus('PENDING', { requiresExceptionApproval: false, exceptionApprovedBy: a.id, exceptionApprovedAt: new Date() });
      else await setStatus('REJECTED');
      return { status: action === 'APPROVE_EXCEPTION' ? 'PENDING' : 'REJECTED' };
    }
    if (n.status === 'EXCEPTION_REQUIRED') throw new FeesError(409, 'EXCEPTION_PENDING', 'Awaiting administrator exception approval');

    // Turn-taking: the party who made the current offer cannot accept/reject it themselves.
    const lastByAgent = cur.proposerRole === 'AGENT';
    if (action === 'ACCEPT' || action === 'REJECT') {
      if (lastByAgent && !isOwnerSide) throw new FeesError(403, 'NOT_YOUR_TURN', 'Owner/agency must respond to the agent offer');
      if (!lastByAgent && !isAgent) throw new FeesError(403, 'NOT_YOUR_TURN', 'Agent must respond to the counter-offer');
      await tx.update(feeNegotiationOffers).set({ status: action === 'ACCEPT' ? 'ACCEPTED' : 'REJECTED' }).where(eq(feeNegotiationOffers.id, cur.id));
      await respond(action);
      if (action === 'REJECT') { await setStatus('REJECTED'); return { status: 'REJECTED' }; }
      await setStatus('ACCEPTED');
      const term = await attachAcceptedTerms(tx, a, n, cur);
      return { status: 'ACCEPTED', dealFeeTermId: term.id };
    }
    if (action === 'COUNTER_OFFER') {
      if (lastByAgent && !isOwnerSide) throw new FeesError(403, 'NOT_YOUR_TURN', 'Owner/agency must respond');
      if (!lastByAgent && !isAgent) throw new FeesError(403, 'NOT_YOUR_TURN', 'Agent must respond');
      const [policy] = await tx.select().from(feePolicies).where(eq(feePolicies.id, n.policyId!)).limit(1);
      const method = b.calculationMethod || cur.calculationMethod;
      const needsEx = validateOfferAgainstPolicy(policy, { calculationMethod: method, proposedRate: b.proposedRate ?? cur.proposedRate }, false);
      if (needsEx) throw new FeesError(422, 'OUTSIDE_POLICY_LIMITS', 'Counter-offers must stay within policy limits');
      const allocs = b.payerAllocations || cur.payerAllocations;
      CommissionCalculationEngine.calculate({
        calculationMethod: method, calculationBase: b.calculationBase || cur.calculationBase,
        rate: b.proposedRate ?? cur.proposedRate, fixedAmount: b.proposedFixedAmount ?? cur.proposedFixedAmount,
        capAmount: b.capAmount ?? cur.capAmount, tiersConfig: b.tiersConfig ?? cur.tiersConfig as any,
        formulaExpression: b.formulaExpression ?? cur.formulaExpression, currency: cur.currency, payerAllocations: allocs,
        values: { monthlyRent: 1000, contractMonths: 12 },
      });
      await tx.update(feeNegotiationOffers).set({ status: 'COUNTERED' }).where(eq(feeNegotiationOffers.id, cur.id));
      const [o] = await tx.insert(feeNegotiationOffers).values({
        negotiationId: id, proposerUserId: a.id, proposerRole: role, calculationMethod: method,
        calculationBase: b.calculationBase || cur.calculationBase,
        proposedRate: (b.proposedRate ?? cur.proposedRate) != null ? String(b.proposedRate ?? cur.proposedRate) : null,
        proposedFixedAmount: (b.proposedFixedAmount ?? cur.proposedFixedAmount) != null ? String(b.proposedFixedAmount ?? cur.proposedFixedAmount) : null,
        capAmount: b.capAmount ?? cur.capAmount, tiersConfig: b.tiersConfig ?? cur.tiersConfig,
        formulaExpression: b.formulaExpression ?? cur.formulaExpression, frequency: b.frequency || cur.frequency,
        currency: cur.currency, payerAllocations: allocs, notes: b.notes,
      }).returning();
      await respond('COUNTER_OFFER', o.id);
      await setStatus('COUNTER_OFFERED', { currentOfferId: o.id });
      const notifyUser = isAgent ? n.ownerUserId : n.agentUserId;
      if (notifyUser) await tx.insert(notifications).values({ userId: notifyUser, category: 'FEES', title: 'Commission counter-offer', message: 'A counter-offer was submitted on a commission negotiation.', sourceDomain: 'FEES_CENTER', entityType: 'FEE_NEGOTIATION', entityId: id });
      return { status: 'COUNTER_OFFERED', offerId: o.id };
    }
    throw new FeesError(400, 'INVALID_ACTION', 'action must be ACCEPT, REJECT, COUNTER_OFFER, CANCEL, APPROVE_EXCEPTION or REJECT_EXCEPTION');
  });
}

async function attachAcceptedTerms(tx: any, a: Actor, n: any, offer: any) {
  const [ver] = await tx.select().from(feePolicyVersions).where(and(eq(feePolicyVersions.policyId, n.policyId), eq(feePolicyVersions.versionNumber, (await tx.select().from(feePolicies).where(eq(feePolicies.id, n.policyId)).limit(1))[0].activeVersionNumber))).limit(1);
  const allocs: PayerAllocationRule[] = offer.payerAllocations;
  const payerTypes = Array.from(new Set(allocs.map((x) => x.partyType)));
  const [term] = await tx.insert(dealFeeTerms).values({
    dealId: n.dealId, leaseId: n.leaseId, propertyId: n.propertyId, feeTypeId: n.feeTypeId, policyId: n.policyId,
    policyVersionId: ver?.id, negotiationId: n.id, calculationMethod: offer.calculationMethod, calculationBase: offer.calculationBase,
    rate: offer.proposedRate, fixedAmount: offer.proposedFixedAmount, tiersConfig: offer.tiersConfig, capAmount: offer.capAmount,
    formulaExpression: offer.formulaExpression, frequency: offer.frequency, currency: offer.currency,
    agreedPayerType: payerTypes.length > 1 ? 'SHARED' : payerTypes[0], beneficiaryType: 'AGENT', beneficiaryUserId: n.agentUserId,
    status: 'AGREED',
  }).returning();
  for (const al of allocs) {
    await tx.insert(dealFeeAllocations).values({
      dealFeeTermId: term.id, payerPartyType: al.partyType, payerUserId: al.partyId, allocationType: al.allocationType,
      allocationValue: String(al.value), currency: offer.currency,
    });
  }
  await tx.insert(dealFeeCollectionRules).values([
    { dealFeeTermId: term.id, collectorType: 'PLATFORM' },
    { dealFeeTermId: term.id, collectorType: 'AGENT', collectorUserId: n.agentUserId },
  ]);
  await auditFee(a, 'DEAL_FEE_TERMS_ATTACHED', 'DealFeeTerm', term.id, { dealId: n.dealId, propertyId: n.propertyId, after: term }, tx);
  return term;
}

/** Called on lease confirmation: locks all AGREED terms; ordinary updates are then rejected. */
export async function lockDealFeeTerms(a: Actor, dealId: string, tx: any = db) {
  const terms = await tx.select().from(dealFeeTerms).where(and(eq(dealFeeTerms.dealId, dealId), eq(dealFeeTerms.status, 'AGREED')));
  for (const t of terms) {
    await tx.update(dealFeeTerms).set({ status: 'LOCKED', lockedAt: new Date(), lockedBy: a.id, updatedAt: new Date() }).where(eq(dealFeeTerms.id, t.id));
    if (t.negotiationId) await tx.update(feeNegotiations).set({ lockedAt: new Date() }).where(eq(feeNegotiations.id, t.negotiationId));
    await auditFee(a, 'DEAL_FEE_TERMS_LOCKED', 'DealFeeTerm', t.id, { dealId, propertyId: t.propertyId }, tx);
  }
  return terms.length;
}

export async function updateDealFeeTerm(a: Actor, id: string, _patch: any) {
  const [t] = await db.select().from(dealFeeTerms).where(eq(dealFeeTerms.id, id)).limit(1);
  if (!t) throw new FeesError(404, 'TERM_NOT_FOUND', 'Deal fee term not found');
  if (t.status === 'LOCKED') throw new FeesError(409, 'TERMS_LOCKED', 'Locked fee terms can only change via an approved amendment');
  throw new FeesError(405, 'USE_NEGOTIATION', 'Fee terms change only through negotiation or policy amendment');
}

