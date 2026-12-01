import { Router, Response } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { CommissionCalculationEngine } from '../services/fees-center/calculation-engine.js';
import * as pn from '../services/fees-center/policy-negotiation.js';
import * as bc from '../services/fees-center/billing-collections.js';

const router = Router();
router.use(requireAuth);

const actor = (req: any): pn.Actor => ({
  id: req.user.id, roles: req.user.roles || [], organizationId: req.user.organizationId, ip: req.ip,
});

function fail(res: Response, e: any) {
  if (e instanceof pn.FeesError) return res.status(e.status).json({ error: e.code, message: e.message });
  if (e?.message?.includes('DATABASE_NOT_CONFIGURED')) return res.status(503).json({ error: 'DATABASE_NOT_CONFIGURED' });
  // Calculation / validation errors thrown by the engine are client errors
  if (/must|required|cannot|Invalid|Unknown|forbidden|Unsupported|Division|Formula|Unexpected|Expected/i.test(e?.message || '')) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: e.message });
  }
  console.error('[FEES_CENTER]', e);
  return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Unexpected fees center error' });
}
const h = (fn: (req: any, res: Response) => Promise<any>) => async (req: any, res: Response) => {
  try { await fn(req, res); } catch (e) { fail(res, e); }
};
const adminOnly = (req: any) => { if (!pn.isFeesAdmin(actor(req))) throw new pn.FeesError(403, 'FORBIDDEN', 'Administrator authority required'); };

// ---- Calculation preview (no financial transactions are created)
router.post('/fee-calculations/preview', h(async (req, res) => {
  const b = req.body || {};
  res.json(CommissionCalculationEngine.calculate({
    calculationMethod: b.calculationMethod, calculationBase: b.calculationBase, frequency: b.frequency, rate: b.rate,
    fixedAmount: b.fixedAmount, minAmount: b.minAmount, capAmount: b.capAmount, tiersConfig: b.tiersConfig,
    formulaExpression: b.formulaExpression, currency: b.currency, roundingMethod: b.roundingMethod,
    payerAllocations: b.payerAllocations, policyVersion: b.policyVersion, values: b.values || {},
  }));
}));

// ---- Policies
router.get('/fee-policies', h(async (_req, res) => res.json({ policies: await pn.listPolicies() })));
router.post('/fee-policies', h(async (req, res) => { adminOnly(req); res.status(201).json(await pn.createPolicy(actor(req), req.body || {})); }));
router.get('/fee-policies/:id', h(async (req, res) => res.json(await pn.getPolicy(req.params.id))));
router.post('/fee-policies/:id/versions', h(async (req, res) => { adminOnly(req); res.status(201).json(await pn.createPolicyVersion(actor(req), req.params.id, req.body || {})); }));
router.get('/fee-policies/:id/versions', h(async (req, res) => res.json({ versions: await pn.listPolicyVersions(req.params.id) })));
router.post('/fee-policies/:id/change-preview', h(async (req, res) => { res.json(await bc.previewPolicyChange(actor(req), req.params.id, { ...req.body, execute: false })); }));
router.post('/fee-policies/:id/change-execute', h(async (req, res) => { res.status(201).json(await bc.previewPolicyChange(actor(req), req.params.id, { ...req.body, execute: true })); }));
router.post('/fee-policy-change-items/:id/approve', h(async (req, res) => res.json(await bc.approvePolicyChangeItem(actor(req), req.params.id))));

// ---- Negotiations
router.post('/deals/:dealId/fee-negotiations', h(async (req, res) => res.status(201).json(await pn.startNegotiation(actor(req), req.params.dealId, req.body || {}))));
router.get('/deals/:dealId/fee-negotiations', h(async (req, res) => res.json({ negotiations: await pn.listDealNegotiations(actor(req), req.params.dealId) })));
router.post('/fee-negotiations/:id/offers', h(async (req, res) => res.status(201).json(await pn.respondToNegotiation(actor(req), req.params.id, { ...req.body, action: 'COUNTER_OFFER' }))));
router.post('/fee-negotiations/:id/responses', h(async (req, res) => res.json(await pn.respondToNegotiation(actor(req), req.params.id, req.body || {}))));
router.patch('/deal-fee-terms/:id', h(async (req, res) => res.json(await pn.updateDealFeeTerm(actor(req), req.params.id, req.body))));

// ---- Deal billing & collections
router.post('/deals/:dealId/fee-terms/lock', h(async (req, res) => {
  await bc.assertDealAccess(actor(req), req.params.dealId, 'COLLECT');
  res.json(await bc.onLeaseConfirmed(actor(req), req.params.dealId));
}));
router.get('/deals/:dealId/fee-ledger', h(async (req, res) => res.json(await bc.getDealLedgerView(actor(req), req.params.dealId))));
router.post('/deals/:dealId/fee-charges/monthly', h(async (req, res) => res.status(201).json(await bc.generateMonthlyCharges(actor(req), req.params.dealId, req.body?.period, req.body?.extras || []))));
router.post('/deals/:dealId/fee-charges', h(async (req, res) => res.status(201).json(await bc.addManualCharge(actor(req), req.params.dealId, req.body || {}))));
router.post('/deals/:dealId/fee-collections', h(async (req, res) => {
  const r = await bc.recordCollection(actor(req), req.params.dealId, req.body || {});
  res.status(r.duplicate ? 200 : 201).json(r);
}));
router.post('/fee-collections/:id/refunds', h(async (req, res) => res.status(201).json(await bc.refundCollection(actor(req), req.params.id, req.body || {}))));
router.post('/leases/:leaseId/move-out-statement', h(async (req, res) => res.json(await bc.moveOutStatement(actor(req), req.params.leaseId, req.body || {}))));

// ---- Settlements & reports
router.get('/fee-settlements/positions', h(async (req, res) => res.json(await bc.getSettlementPositions(actor(req), { propertyId: req.query.propertyId as string, dealId: req.query.dealId as string }))));
router.post('/fee-settlements', h(async (req, res) => res.status(201).json(await bc.createSettlement(actor(req), req.body || {}))));
router.post('/fee-settlements/:id/payments', h(async (req, res) => res.status(201).json(await bc.paySettlement(actor(req), req.params.id, req.body || {}))));
router.get('/fee-reports/summary', h(async (req, res) => res.json(await bc.feesReport(actor(req)))));

export default router;

