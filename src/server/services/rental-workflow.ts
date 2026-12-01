import { and, eq, inArray } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { agentProfiles, agentPropertyAssignments, auditLogs, feeChargeObligations, feeCharges, financialPolicies, ownershipRecords, properties, users, type RentalParty, type RentalRoles } from '../../db/schema.js';
import { Permission } from '../../types/index.js';
import { FeesError, type Actor } from './fees-center/policy-negotiation.js';
import { createCharge } from './fees-center/billing-collections.js';
import { CommissionCalculationEngine } from './fees-center/calculation-engine.js';

export const LEASING = [Permission.VIEW_PROPERTY, Permission.VIEW_FINANCIALS, Permission.CREATE_LISTING, Permission.EDIT_LISTING, Permission.PUBLISH_LISTING, Permission.MANAGE_APPLICATIONS, Permission.MANAGE_LEASES];
export const MANAGEMENT = [Permission.VIEW_PROPERTY, Permission.VIEW_FINANCIALS, Permission.COLLECT_RENT, Permission.MANAGE_FINANCIALS];
export const OWNER_ROLES: RentalRoles = { leasing: { kind: 'OWNER' }, management: { kind: 'OWNER' } };
const marker = 'RENTAL_WORKFLOW';
export interface RentalActor extends Actor { activeRole?: string; organizationId?: string; }
export function scopeActor(user: any): RentalActor {
  // Do not combine permissions from other workspaces in a multi-role session.
  const roles = (user.roles || []) as string[];
  const activeRole = user.activeRole || (roles.length === 1 ? roles[0] : '');
  const aliases: Record<string,string[]> = {PLATFORM_ADMIN:['PLATFORM_ADMIN','SUPER_ADMIN','ADMIN'],PROPERTY_OWNER:['PROPERTY_OWNER','OWNER'],AGENT_BROKER:['AGENT_BROKER','AGENT','BROKER'],TENANT:['TENANT'],SUPER_ADMIN:['SUPER_ADMIN']};
  const canonical = Object.keys(aliases).find(k=>k===activeRole || (k!=='SUPER_ADMIN'&&aliases[k].includes(activeRole))) || activeRole;
  const permitted = (aliases[canonical] || [canonical]).some(r=>roles.includes(r));
  return { id: user.id, roles: permitted && user.isActive!==false ? [canonical] : [], activeRole:canonical, organizationId: user.organizationId || undefined, ip: user.ip };
}
export const isAdmin = (a: Actor) => a.roles.some(r => ['PLATFORM_ADMIN','SUPER_ADMIN'].includes(r));
export const isAgent = (a: Actor) => a.roles.some(r => ['AGENT','AGENT_BROKER','BROKER'].includes(r));
export const isOwner = (a: Actor) => a.roles.includes('PROPERTY_OWNER');
export const isTenant = (a: Actor) => a.roles.includes('TENANT');
export function fail(status: number, code: string, message: string): never { throw new FeesError(status, code, message); }
export function rate(value: unknown): number {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) fail(400,'INVALID_RATE','Fee rate is required.');
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) fail(400,'INVALID_RATE','Fee rate must be between 0 and 100 percent.');
  return n;
}
export function amount(value: unknown, currency: string, allowZero = false): number {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) fail(400,'INVALID_AMOUNT','Amount is required.');
  const n = Number(value), scale = currency === 'IQD' ? 1 : 100;
  if (!Number.isFinite(n) || n < 0 || (!allowZero && n === 0) || n > 1e12 || Math.abs(n * scale - Math.round(n * scale)) > 0.0001)
    fail(400,'INVALID_AMOUNT','Enter a valid positive amount in the selected currency.');
  return n;
}
export function date(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value)
    fail(400,'INVALID_DATE','Use a valid date (YYYY-MM-DD).');
  return value;
}
export async function access(a: Actor, propertyId: string, tx: any = db) {
  const [prop] = await tx.select().from(properties).where(eq(properties.id, propertyId)).limit(1);
  if (!prop) fail(404,'NOT_FOUND','Property not found.');
  const owners = await tx.select().from(ownershipRecords).where(eq(ownershipRecords.propertyId, propertyId));
  const own = isOwner(a) && owners.some((o:any) => o.ownerId === a.id && ['VERIFIED','PENDING_VERIFICATION','REJECTED'].includes(o.status));
  const verifiedOwner = own && owners.some((o:any) => o.ownerId === a.id && o.status === 'VERIFIED');
  const admin = isAdmin(a);
  const [profile] = isAgent(a) ? await tx.select({id:agentProfiles.id}).from(agentProfiles).where(and(eq(agentProfiles.userId,a.id),eq(agentProfiles.status,'ACTIVE'))).limit(1) : [];
  const assignments = profile ? await tx.select().from(agentPropertyAssignments).where(and(eq(agentPropertyAssignments.userId,a.id),eq(agentPropertyAssignments.propertyId,propertyId),eq(agentPropertyAssignments.status,'ACTIVE'))) : [];
  const permissions = new Set<string>(assignments.filter((r:any) => (!r.expiryDate || r.expiryDate > new Date()) && (!r.effectiveDate || r.effectiveDate <= new Date())).flatMap((r:any) => r.permissions));
  // An owner retains full oversight; agents only receive their explicitly delegated capabilities.
  const verified = prop.verificationStatus === 'VERIFIED' || prop.status === 'VERIFIED';
  return { prop, owners, view: admin || own || permissions.has(Permission.VIEW_PROPERTY) || permissions.has(Permission.VIEW_FINANCIALS),
    assign: admin || verifiedOwner, approve: admin || verifiedOwner, verify: admin,
    lease: verified && (admin || verifiedOwner || permissions.has(Permission.MANAGE_LEASES)),
    advertise: verified && (admin || verifiedOwner || permissions.has(Permission.PUBLISH_LISTING)),
    manage: verified && (admin || verifiedOwner || permissions.has(Permission.COLLECT_RENT)),
    financial: admin || verifiedOwner || permissions.has(Permission.VIEW_FINANCIALS) };
}
export async function mustAccess(a: Actor, propertyId: string, capability: 'view'|'assign'|'approve'|'verify'|'lease'|'advertise'|'manage'|'financial', tx: any = db) {
  const result = await access(a, propertyId, tx);
  if (!result[capability]) fail(403,'FORBIDDEN','You do not have this property permission.');
  return result;
}
export async function audit(tx: any, a: Actor, action: string, resourceType: string, resourceId: string, changes: any) {
  await tx.insert(auditLogs).values({ actorUserId:a.id, actorRole:a.roles[0] || 'UNKNOWN', action, resourceType, resourceId, changes, ipAddress:a.ip });
}
async function validateParty(tx: any, p: any): Promise<RentalParty> {
  if (!p || !['OWNER','SYSTEM','AGENT'].includes(p.kind)) fail(400,'INVALID_PARTY','Choose owner, agent or system agent.');
  if (p.kind !== 'AGENT') return {kind:p.kind};
  const [agent] = await tx.select({id:agentProfiles.id}).from(agentProfiles).innerJoin(users,eq(users.id,agentProfiles.userId))
    .where(and(eq(agentProfiles.userId,p.userId || ''),eq(agentProfiles.status,'ACTIVE'),eq(users.isActive,true))).limit(1);
  if (!agent) fail(400,'INVALID_AGENT','Choose an active verified agent.');
  return {kind:'AGENT',userId:p.userId};
}
export async function assignRoles(a: Actor, propertyId: string, request: any) {
  return db.transaction(async tx => {
    await tx.select({id:properties.id}).from(properties).where(eq(properties.id,propertyId)).for('update');
    await mustAccess(a,propertyId,'assign',tx);
    const roles: RentalRoles = {leasing:await validateParty(tx,request.leasing),management:await validateParty(tx,request.management)};
    // Only supersede assignments created by this workflow; preserve legacy agreements.
    const existing = await tx.select().from(agentPropertyAssignments).where(and(eq(agentPropertyAssignments.propertyId,propertyId),eq(agentPropertyAssignments.status,'ACTIVE')));
    for (const row of existing.filter(r => r.permissions.includes(marker))) await tx.update(agentPropertyAssignments).set({status:'REVOKED',updatedAt:new Date()}).where(eq(agentPropertyAssignments.id,row.id));
    const grants = new Map<string, Set<string>>();
    for (const [party,perms] of [[roles.leasing,LEASING],[roles.management,MANAGEMENT]] as const) {
      if (party.kind !== 'AGENT' || !party.userId) continue;
      const set = grants.get(party.userId) || new Set<string>([marker]); perms.forEach(p=>set.add(p)); grants.set(party.userId,set);
    }
    for (const [userId,permissions] of grants) {
      const [profile] = await tx.select().from(agentProfiles).where(eq(agentProfiles.userId,userId)).limit(1);
      await tx.insert(agentPropertyAssignments).values({userId,agentId:profile.id,propertyId,assignedBy:a.id,permissions:[...permissions],status:'ACTIVE'});
    }
    await tx.update(properties).set({rentalRoles:roles,updatedAt:new Date()}).where(eq(properties.id,propertyId));
    await audit(tx,a,'RENTAL_ROLES_ASSIGNED','Property',propertyId,roles);
    return roles;
  });
}
export async function platformRate(tx: any = db) {
  const [r] = await tx.select().from(financialPolicies).where(and(eq(financialPolicies.policyType,'PLATFORM_FEE_RATE'),eq(financialPolicies.active,true))).limit(1);
  if (!r) fail(409,'FEE_NOT_CONFIGURED','Administrator must configure the global system fee first.');
  return rate(r.policyValue);
}
export async function setPlatformRate(a: Actor,value: unknown) {
  if (!isAdmin(a)) fail(403,'FORBIDDEN','Administrator required.');
  const r = rate(value);
  return db.transaction(async tx => {
    await tx.insert(financialPolicies).values({policyType:'PLATFORM_FEE_RATE',policyValue:String(r),active:true,description:'Uniform system fee for rental transactions'})
      .onConflictDoUpdate({target:financialPolicies.policyType,set:{policyValue:String(r),active:true,updatedAt:new Date(),effectiveFrom:new Date()}});
    await audit(tx,a,'PLATFORM_FEE_RATE_UPDATED','FinancialPolicy','PLATFORM_FEE_RATE',{rate:r});
    return r;
  });
}
/** Additional owner-side charges use the existing Fees Center. Rent principal and the system rent deduction remain in the rent ledger. */
export async function postProcessingFees(tx: any, a: Actor, lease: any, event: 'CONTRACT'|'RENT'|'SERVICE', sourceId: string, base: number, currency: string, occurred: string) {
  const terms = lease.rentalFeeTerms;
  if (!terms) return;
  const property = await tx.query.properties.findFirst({where:eq(properties.id,lease.propertyId)});
  const party: RentalParty = event === 'CONTRACT' ? terms.leasing : (property?.rentalRoles?.management || terms.management);
  const matchingManager = party.kind === terms.management.kind && party.userId === terms.management.userId;
  const customRate = event === 'CONTRACT' ? terms.contractRate : !matchingManager ? 0 : event === 'RENT' ? terms.rentRate : terms.serviceRate;
  const feeCode = event === 'CONTRACT' ? 'CONTRACT_PROCESSING_FEE' : event === 'RENT' ? 'RENT_PAYMENT_PROCESSING' : 'SERVICE_PAYMENT_PROCESSING';
  const charge = async (feeCode: string, r: number, beneficiary: {type:string,userId?:string}, component: string) => {
    const snapshot = CommissionCalculationEngine.calculate({calculationMethod:'PERCENTAGE',calculationBase:'COLLECTED_AMOUNT',rate:r,currency,values:{collectedAmount:base}});
    if (Number(snapshot.result) === 0) return;
    await createCharge(tx,a,lease.id,lease.propertyId,lease.id,currency,{
      feeCode,category:'COMMISSION_CHARGE',description:component,amount:snapshot.result,baseAmount:base,
      period:occurred.slice(0,7),dueDate:occurred.slice(0,10),sourceRef:`rental:${event}:${sourceId}:${component}`,
      payers:[{partyType:'OWNER',partyId:terms.ownerId,pct:100}],beneficiary,snapshot:{...snapshot,sourceId,event,component}
    });
  };
  if (party.kind !== 'OWNER') await charge(feeCode, customRate, party.kind === 'SYSTEM' ? {type:'PLATFORM'} : {type:'AGENT',userId:party.userId}, event+' processing');
  if (event !== 'RENT') await charge('PLATFORM_COMMISSION',await platformRate(tx),{type:'PLATFORM'},event+' system fee');
}
/** A rent reversal must not leave a charge outstanding. Paid fees must first be refunded in the fees center. */
export async function reverseProcessingFees(tx:any,a:Actor, leaseId:string, sourceId:string) {
  const rows = await tx.select().from(feeCharges).where(eq(feeCharges.leaseId,leaseId)).for('update');
  for (const row of rows.filter((r:any) => r.calculationSnapshot?.sourceId===sourceId && r.calculationSnapshot?.event==='RENT' && r.status!=='REVERSED')) {
    if (Number(row.paidAmount)>0) fail(409,'FEE_REFUND_REQUIRED','Refund the associated processing fee before reversing the rent.');
    await tx.update(feeChargeObligations).set({status:'REVERSED',outstandingAmount:'0',updatedAt:new Date()}).where(eq(feeChargeObligations.chargeId,row.id));
    await tx.update(feeCharges).set({status:'REVERSED',outstandingAmount:'0',updatedAt:new Date()}).where(eq(feeCharges.id,row.id));
    await audit(tx,a,'RENT_PROCESSING_FEE_REVERSED','FeeCharge',row.id,{sourceId});
  }
}
