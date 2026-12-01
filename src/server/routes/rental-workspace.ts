import { Router } from 'express';
import { and, eq, inArray, desc, sql } from 'drizzle-orm';
import { db } from '../../db/index.js';
import { agentProfiles, agentPropertyAssignments, users, properties, ownershipRecords, listings, rentalApplications, leases, leaseTenants, rentSchedules, utilityBills, paymentRecords, units, feeCharges, feeChargeObligations, feeTypes, commissions, managementAgreements, type RentalFeeTerms } from '../../db/schema.js';
import { requireAuth } from '../middleware/auth.js';
import { propertyRepository } from '../repositories/properties.js';
import { ownerRepository } from '../repositories/owner.js';
import { leaseRepository } from '../repositories/leases.js';
import { tenantRepository } from '../repositories/tenant.js';
import { utilityBillRepository } from '../repositories/utility-bills.js';
import { rentalAcquisitionRepository } from '../repositories/rental-acquisition.js';
import { commissionService } from '../services/commission.js';
import { recordCollection } from '../services/fees-center/billing-collections.js';
import { FeesError } from '../services/fees-center/policy-negotiation.js';
import { access, amount, assignRoles, audit, date, fail, isAdmin, isAgent, isOwner, isTenant, mustAccess, OWNER_ROLES, platformRate, rate, scopeActor, setPlatformRate } from '../services/rental-workflow.js';

const router = Router();
const h = (fn:(req:any,res:any,a:ReturnType<typeof scopeActor>)=>Promise<any>) => async(req:any,res:any) => {
  try { const a=scopeActor(req.user || {}); a.ip=req.ip; await fn(req,res,a); }
  catch(e:any) {
    if(e instanceof FeesError) return res.status(e.status).json({error:e.code,message:e.message});
    if(/FORBIDDEN|AUTHORITY_REQUIRED|UNAUTHORIZED/i.test(e.message || '')) return res.status(403).json({error:'FORBIDDEN',message:e.message});
    if(/VALIDATION|cannot|exceed|not found|already|invalid|required|must|overlap/i.test(e.message || '') && !e.message?.includes('Failed query')) return res.status(400).json({error:'VALIDATION_ERROR',message:e.message});
    console.error('[RENTAL_WORKSPACE]', e);
    res.status(500).json({error:'INTERNAL_ERROR',message:'Unable to complete the request. No unconfirmed data is shown.'});
  }
};
const roles = (a:any) => { if (!isOwner(a)&&!isAdmin(a)&&!isAgent(a)&&!isTenant(a)) fail(403,'WORKSPACE_REQUIRED','Select an owner, agent, tenant or platform administrator workspace.'); };
const key = (value:any) => { if(typeof value!=='string'||!/^[a-zA-Z0-9_-]{8,100}$/.test(value)) fail(400,'KEY_REQUIRED','Valid request key required.'); return value; };
const currentDay = () => new Date().toISOString().slice(0,10);
const activeLease = (l:any) => ['ACTIVE','EXPIRING'].includes(l.status);
const currencyOf = (l:any) => l.currency || 'IQD';
const getLease = async(id:string) => { const [l]=await db.select().from(leases).where(eq(leases.id,id)).limit(1); if(!l) fail(404,'NOT_FOUND','Contract not found.'); return l; };
const primaryTenant = async(id:string) => { const [t]=await db.select().from(leaseTenants).where(and(eq(leaseTenants.leaseId,id),eq(leaseTenants.isPrimary,true))).limit(1); if(!t) fail(409,'TENANT_MISSING','The contract has no primary tenant.'); return t.tenantId; };
const validCurrency = (c:unknown) => { if(c!=='IQD'&&c!=='USD') fail(400,'INVALID_CURRENCY','Select IQD or USD.'); return c; };

// Public rental advertisements deliberately contain only public fields.
router.get('/advertisements',h(async(req,res)=>{
  const rows=await db.select({id:listings.id,propertyId:listings.propertyId,title:listings.title,description:listings.description,price:listings.price,currency:listings.currency,type:properties.type,address:properties.address})
    .from(listings).innerJoin(properties,eq(properties.id,listings.propertyId))
    .where(and(eq(listings.type,'FOR_RENT'),eq(listings.status,'PUBLISHED'),eq(properties.verificationStatus,'VERIFIED'))).orderBy(desc(listings.createdAt)).limit(200);
  res.json({items:rows});
}));
router.use(requireAuth);

router.get('/dashboard',h(async(req,res,a)=>{
  roles(a);
  const admin=isAdmin(a), tenant=isTenant(a);
  const ids=new Set<string>();
  if(admin) (await db.select({id:properties.id}).from(properties)).forEach(r=>ids.add(r.id));
  if(isOwner(a)) (await db.select({id:ownershipRecords.propertyId}).from(ownershipRecords).where(eq(ownershipRecords.ownerId,a.id))).forEach(r=>ids.add(r.id));
  if(isAgent(a)) (await db.select({id:agentPropertyAssignments.propertyId}).from(agentPropertyAssignments).where(and(eq(agentPropertyAssignments.userId,a.id),eq(agentPropertyAssignments.status,'ACTIVE')))).forEach(r=>ids.add(r.id));
  const tenantLeaseIds=tenant ? (await db.select({id:leaseTenants.leaseId,propertyId:leases.propertyId}).from(leaseTenants).innerJoin(leases,eq(leases.id,leaseTenants.leaseId)).where(eq(leaseTenants.tenantId,a.id))) : [];
  tenantLeaseIds.forEach(r=>ids.add(r.propertyId));
  const tenantApps=tenant ? await db.select().from(rentalApplications).where(eq(rentalApplications.applicantUserId,a.id)) : [];
  tenantApps.forEach(r=>ids.add(r.propertyId));
  const result=[];
  for(const id of ids) {
    const rights=await access(a,id);
    if(!tenant&&!rights.view) continue;
    const p=rights.prop;
    const pLeases = tenant ? tenantLeaseIds.filter(r=>r.propertyId===id).map(r=>r.id) : null;
    const canReadLease = tenant || rights.financial || rights.lease;
    const contracts=canReadLease && (!pLeases||pLeases.length) ? await db.select().from(leases).where(and(eq(leases.propertyId,id),pLeases?inArray(leases.id,pLeases):undefined)).orderBy(desc(leases.createdAt)) : [];
    const leaseIds=contracts.map(l=>l.id);
    const tenancy=leaseIds.length ? await db.select({leaseId:leaseTenants.leaseId,tenantId:users.id,name:sql<string>`${users.firstName} || ' ' || ${users.lastName}`}).from(leaseTenants).innerJoin(users,eq(leaseTenants.tenantId,users.id)).where(and(inArray(leaseTenants.leaseId,leaseIds),eq(leaseTenants.isPrimary,true),tenant?eq(leaseTenants.tenantId,a.id):undefined)): [];
    const schedules=leaseIds.length && (tenant||rights.financial) ? await db.select().from(rentSchedules).where(inArray(rentSchedules.leaseId,leaseIds)).orderBy(rentSchedules.dueDate) : [];
    const bills=(tenant||rights.financial)?await db.select().from(utilityBills).where(and(eq(utilityBills.propertyId,id),tenant?eq(utilityBills.tenantId,a.id):undefined)).orderBy(desc(utilityBills.billingDate)):[];
    const payments=leaseIds.length&&(tenant||rights.financial)?await db.select().from(paymentRecords).where(and(inArray(paymentRecords.leaseId,leaseIds),tenant?eq(paymentRecords.payerId,a.id):undefined)).orderBy(desc(paymentRecords.recordedDate)):[];
    const fees=!tenant&&rights.financial?await db.select({charge:feeCharges,type:feeTypes.code,payer:feeChargeObligations.payerUserId,beneficiary:feeChargeObligations.beneficiaryPartyType,beneficiaryUserId:feeChargeObligations.beneficiaryUserId}).from(feeCharges).innerJoin(feeTypes,eq(feeCharges.feeTypeId,feeTypes.id)).innerJoin(feeChargeObligations,eq(feeCharges.id,feeChargeObligations.chargeId)).where(eq(feeCharges.propertyId,id)):[];
    const rentFees=!tenant&&rights.financial?await db.select().from(commissions).where(eq(commissions.propertyId,id)):[];
    const applications=tenant?tenantApps.filter(r=>r.propertyId===id):rights.lease?await db.select({application:rentalApplications,name:sql<string>`${users.firstName} || ' ' || ${users.lastName}`}).from(rentalApplications).innerJoin(users,eq(users.id,rentalApplications.applicantUserId)).where(eq(rentalApplications.propertyId,id)).then(rows=>rows.map(r=>({...r.application,name:r.name}))) : [];
    const ads=!tenant&&rights.view?await db.select().from(listings).where(and(eq(listings.propertyId,id),eq(listings.type,'FOR_RENT'))):[];
    const propertyUnits=!tenant&&rights.view?await db.select().from(units).where(eq(units.propertyId,id)):[];
    result.push({id:p.id,name:p.name,type:p.type,address:p.address,currency:p.currency||'IQD',verificationStatus:p.verificationStatus,status:p.status,rentalRoles:p.rentalRoles||OWNER_ROLES,
      permissions:{assign:rights.assign,approve:rights.approve,advertise:rights.advertise,lease:rights.lease,manage:rights.manage,verify:rights.verify,financial:rights.financial},
      contracts:contracts.map(l=>({...l,rentalFeeTerms:tenant?undefined:l.rentalFeeTerms,tenant:tenancy.find(t=>t.leaseId===l.id)})),
      schedules,bills,payments,fees:fees.map(f=>({...f.charge,code:f.type,payerId:f.payer,beneficiary:f.beneficiary,beneficiaryUserId:f.beneficiaryUserId})),rentFees,applications,ads,units:propertyUnits});
  }
  const agents=!tenant?await db.select({id:agentProfiles.userId,name:agentProfiles.displayName}).from(agentProfiles).innerJoin(users,eq(users.id,agentProfiles.userId)).where(and(eq(agentProfiles.status,'ACTIVE'),eq(users.isActive,true))):[];
  const systemFeeRate=await platformRate().catch(e=>{if(e instanceof FeesError&&e.code==='FEE_NOT_CONFIGURED')return null;throw e});
  const pendingAgents=admin ? await db.select({id:agentProfiles.userId,name:agentProfiles.displayName,status:agentProfiles.status}).from(agentProfiles).innerJoin(users,eq(users.id,agentProfiles.userId)).where(and(eq(agentProfiles.status,'PENDING_VERIFICATION'),eq(users.isActive,true))) : [];
  const agentProfile=isAgent(a)?await db.query.agentProfiles.findFirst({where:eq(agentProfiles.userId,a.id)}):undefined;
  res.json({role:a.roles[0],admin,tenant,canRegister:isOwner(a),agents,pendingAgents,agentStatus:agentProfile?.status,systemFeeRate,properties:result});
}));

router.post('/properties',h(async(req,res,a)=>{
  if(!isOwner(a)) fail(403,'FORBIDDEN','Property owners register their own property. Agents are assigned afterwards.');
  const b=req.body;
  const prop=await propertyRepository.createProperty(a.id,a.roles,{name:b.name,type:b.type,city:b.city,address:{city:b.city,street:b.street},currency:validCurrency(b.currency),listingType:'NONE',ownerId:a.id,managementPreference:'SELF_MANAGED'},{idempotencyKey:key(b.requestKey),scope:'RENTAL_PROPERTY_CREATE',rentalRoles:OWNER_ROLES});
  res.status(201).json(prop);
}));
router.post('/properties/:id/verify',h(async(req,res,a)=>{
  await mustAccess(a,req.params.id,'verify');
  if(req.body.confirm!==true) fail(400,'CONFIRMATION_REQUIRED','Confirm ownership verification before approving.');
  res.json(await propertyRepository.approveProperty(a.id,a.roles,req.params.id,'Verified in rental workspace'));
}));
router.put('/properties/:id/roles',h(async(req,res,a)=>res.json(await assignRoles(a,req.params.id,req.body))));
router.post('/agents/:id/verify',h(async(req,res,a)=>{
  if(!isAdmin(a)) fail(403,'FORBIDDEN','Administrator required.');
  if(req.body.confirm!==true) fail(400,'CONFIRMATION_REQUIRED','Verify the agent documents before approving.');
  const profile=await db.transaction(async tx=>{
    const [row]=await tx.update(agentProfiles).set({status:'ACTIVE',updatedAt:new Date()}).where(and(eq(agentProfiles.userId,req.params.id),eq(agentProfiles.status,'PENDING_VERIFICATION'))).returning();
    if(!row) fail(409,'INVALID_STATE','Agent is not awaiting verification.');
    await audit(tx,a,'RENTAL_AGENT_VERIFIED','AgentProfile',row.id,{userId:row.userId});
    return row;
  });
  res.json(profile);
}));
router.put('/system-fee',h(async(req,res,a)=>res.json({rate:await setPlatformRate(a,req.body.rate)})));

router.post('/properties/:id/advertisements',h(async(req,res,a)=>{
  const id=req.params.id; const b=req.body;
  const {prop}=await mustAccess(a,id,'advertise');
  const cur=validCurrency(b.currency||prop.currency||'IQD'), price=amount(b.price,cur);
  if(typeof b.title!=='string'||!b.title.trim()||b.title.length>255) fail(400,'INVALID_TITLE','Advertisement title required.');
  const ad=await db.transaction(async tx=>{
    await tx.select().from(properties).where(eq(properties.id,id)).for('update');
    await mustAccess(a,id,'advertise',tx);
    const [occupied]=await tx.select().from(leases).where(and(eq(leases.propertyId,id),inArray(leases.status,['ACTIVE','EXPIRING']),sql`${leases.unitId} IS NULL`)).limit(1);
    if(occupied) fail(409,'OCCUPIED','An active whole-property rental prevents advertising.');
    await tx.update(listings).set({status:'PAUSED',updatedAt:new Date()}).where(and(eq(listings.propertyId,id),eq(listings.type,'FOR_RENT'),eq(listings.status,'PUBLISHED')));
    const [ad]=await tx.insert(listings).values({propertyId:id,publisherUserId:a.id,type:'FOR_RENT',title:b.title.trim(),description:typeof b.description==='string'?b.description.slice(0,4000):null,price:String(price),currency:cur,status:'PUBLISHED'}).returning();
    await audit(tx,a,'RENTAL_ADVERTISED','Listing',ad.id,{propertyId:id,price,cur});
    return ad;
  });
  res.status(201).json(ad);
}));
router.post('/advertisements/:id/pause',h(async(req,res,a)=>{
  const [ad]=await db.select().from(listings).where(and(eq(listings.id,req.params.id),eq(listings.type,'FOR_RENT'))).limit(1);
  if(!ad) fail(404,'NOT_FOUND','Advertisement not found.');
  await mustAccess(a,ad.propertyId,'advertise');
  await db.update(listings).set({status:'PAUSED',updatedAt:new Date()}).where(eq(listings.id,ad.id));
  res.json({ok:true});
}));
router.post('/advertisements/:id/apply',h(async(req,res,a)=>{
  if(!isTenant(a)) fail(403,'TENANT_REQUIRED','Select your tenant workspace to apply.');
  const b=req.body;
  res.status(201).json(await rentalAcquisitionRepository.submitApplication(a.id,req.params.id,{notes:typeof b.notes==='string'?b.notes.slice(0,2000):undefined,preferredMoveInDate:b.preferredMoveInDate?date(b.preferredMoveInDate):undefined}));
}));
router.post('/applications/:id/review',h(async(req,res,a)=>{
  const decision=req.body.decision;
  if(!['APPROVED','REJECTED'].includes(decision)) fail(400,'INVALID_DECISION','Choose approve or reject.');
  const result=await db.transaction(async tx=>{
    const [app]=await tx.select().from(rentalApplications).where(eq(rentalApplications.id,req.params.id)).for('update');
    if(!app) fail(404,'NOT_FOUND','Application not found.');
    await mustAccess(a,app.propertyId,'lease',tx);
    if(app.applicantUserId===a.id) fail(403,'FORBIDDEN','Cannot review your own application.');
    if(!['SUBMITTED','UNDER_REVIEW','MORE_INFORMATION_REQUIRED'].includes(app.status||'')) fail(409,'INVALID_STATE','Application already reviewed.');
    const [updated]=await tx.update(rentalApplications).set({status:decision,reviewedAt:new Date(),updatedAt:new Date()}).where(eq(rentalApplications.id,app.id)).returning();
    await audit(tx,a,'RENTAL_APPLICATION_REVIEWED','RentalApplication',app.id,{decision});
    return updated;
  });
  res.json(result);
}));
router.post('/properties/:id/contracts',h(async(req,res,a)=>{
  const b=req.body;
  const {prop,owners,approve}=await mustAccess(a,req.params.id,'lease');
  let [app]=await db.select().from(rentalApplications).where(and(eq(rentalApplications.id,b.applicationId||''),eq(rentalApplications.propertyId,prop.id),eq(rentalApplications.status,'APPROVED'))).limit(1);
  if(!app&&typeof b.tenantEmail==='string'&&b.tenantEmail.trim()) {
    if(b.confirmTenant!==true) fail(400,'CONFIRMATION_REQUIRED','Confirm tenant has requested this contract.');
    const [tenant]=await db.select().from(users).where(and(eq(users.email,b.tenantEmail.trim().toLowerCase()),eq(users.isActive,true))).limit(1);
    if(!tenant||!tenant.roles?.includes('TENANT')||tenant.id===a.id) fail(400,'INVALID_TENANT','Enter the email of an existing tenant account.');
    app=await db.transaction(async tx=>{
      await tx.select().from(properties).where(eq(properties.id,prop.id)).for('update');
      const [existing]=await tx.select().from(rentalApplications).where(and(eq(rentalApplications.applicantUserId,tenant.id),eq(rentalApplications.propertyId,prop.id),inArray(rentalApplications.status,['SUBMITTED','UNDER_REVIEW','MORE_INFORMATION_REQUIRED','APPROVED']))).limit(1);
      if(existing) { if(existing.status!=='APPROVED') fail(409,'APPLICATION_PENDING','Review the existing application first.'); return existing; }
      const [created]=await tx.insert(rentalApplications).values({propertyId:prop.id,applicantUserId:tenant.id,unitId:b.unitId||null,status:'APPROVED',reviewedAt:new Date(),notes:'Direct rental request entered by authorized leasing representative; tenant acceptance still required.'}).returning();
      await audit(tx,a,'DIRECT_RENTAL_REQUEST','RentalApplication',created.id,{tenantId:tenant.id});
      return created;
    });
  }
  if(!app) fail(400,'APPLICATION_REQUIRED','Select an approved application or enter an existing tenant’s email.');
  const verified=owners.filter((o:any)=>o.status==='VERIFIED'&&o.ownerId);
  if(verified.length!==1) fail(409,'OWNER_REQUIRED','This simplified contract requires one verified individual owner.');
  const ownerId=verified[0].ownerId;
  const startDate=date(b.startDate),endDate=date(b.endDate),currency=validCurrency(b.currency||prop.currency||'IQD');
  if(startDate>=endDate || Date.parse(endDate)-Date.parse(startDate)>366*10*86400000) fail(400,'INVALID_TERM','Contract must end after it starts, within 10 years.');
  const rr=prop.rentalRoles||OWNER_ROLES;
  const leasing=isAgent(a)?{kind:'AGENT' as const,userId:a.id}:isAdmin(a)?{kind:'SYSTEM' as const}:{kind:'OWNER' as const};
  const terms:RentalFeeTerms={ownerId,leasingActorId:a.id,leasing,management:rr.management,contractRate:rate(b.contractRate??0),rentRate:rate(b.rentRate??0),serviceRate:rate(b.serviceRate??0)};
  if(terms.leasing.kind==='OWNER'&&terms.contractRate!==0 || terms.management.kind==='OWNER'&&(terms.rentRate!==0||terms.serviceRate!==0)) fail(400,'INVALID_FEE','Self-managed owner services have no agent processing fee.');
  const global=await platformRate();
  if(terms.contractRate+global>1||terms.rentRate+global>1||terms.serviceRate+global>1) fail(400,'INVALID_FEE','Total processing rate cannot exceed 100%.');
  const contract=await ownerRepository.createLease(a,{propertyId:prop.id,unitId:b.unitId||undefined,tenantId:app.applicantUserId,startDate,endDate,rentAmount:amount(b.rentAmount,currency),currency,rentalFeeTerms:terms,requireOwnerApproval:!(isOwner(a)&&approve)});
  res.status(201).json(contract);
}));
router.post('/contracts/:id/decision',h(async(req,res,a)=>{
  const l=await getLease(req.params.id);
  await mustAccess(a,l.propertyId,'approve');
  if(!['APPROVE','REJECT'].includes(req.body.decision)) fail(400,'INVALID_DECISION','Choose approve or reject.');
  res.json(await ownerRepository.decideLeaseApproval(a,l.id,req.body.decision));
}));
router.put('/contracts/:id/management-fees',h(async(req,res,a)=>{
  const l=await getLease(req.params.id);
  const r=await mustAccess(a,l.propertyId,'approve');
  if(!l.rentalFeeTerms||!activeLease(l)) fail(409,'INVALID_STATE','Only active rental workspace contracts support amendments.');
  if(req.body.confirm!==true) fail(400,'CONFIRMATION_REQUIRED','Confirm the agreed management rates.');
  const manager=r.prop.rentalRoles?.management||OWNER_ROLES.management;
  const rentRate=rate(req.body.rentRate),serviceRate=rate(req.body.serviceRate);
  const global=await platformRate();
  if(manager.kind==='OWNER'&&(rentRate!==0||serviceRate!==0)||rentRate+global>1||serviceRate+global>1) fail(400,'INVALID_FEE','Invalid management fee rates.');
  await db.transaction(async tx=>{
    const [locked]=await tx.select().from(leases).where(eq(leases.id,l.id)).for('update');
    if(!locked.rentalFeeTerms||!activeLease(locked)) fail(409,'INVALID_STATE','Contract is no longer active.');
    const terms={...locked.rentalFeeTerms,management:manager,rentRate,serviceRate};
    await tx.update(leases).set({rentalFeeTerms:terms}).where(eq(leases.id,l.id));
    await audit(tx,a,'RENTAL_MANAGEMENT_FEE_AMENDED','Lease',l.id,{before:locked.rentalFeeTerms,after:terms});
  });
  res.json({ok:true});
}));
router.post('/contracts/:id/accept',h(async(req,res,a)=>{
  if(!isTenant(a)) fail(403,'TENANT_REQUIRED','Only the tenant may accept.');
  res.json(await tenantRepository.acceptLeaseOffer(a.id,req.params.id));
}));

// Use the existing canonical rent schedule and commission ledger. Record and confirm are separate
// durable steps; replaying the same request resumes a recorded payment, not a second payment.
router.post('/rent/:id/collect',h(async(req,res,a)=>{
  const [s]=await db.select().from(rentSchedules).where(eq(rentSchedules.id,req.params.id)).limit(1);
  if(!s) fail(404,'NOT_FOUND','Rent installment not found.');
  await mustAccess(a,s.propertyId,'manage');
  const l=await getLease(s.leaseId);
  if(!activeLease(l)) fail(409,'INACTIVE_LEASE','Only active contracts support rent collection.');
  if(['CANCELLED','WAIVED'].includes(s.status||'')) fail(409,'INVALID_STATE','This installment cannot be collected.');
  if(req.body.confirm!==true) fail(400,'CONFIRMATION_REQUIRED','Confirm that payment has been received.');
  const cur=s.currency||currencyOf(l), paymentAmount=amount(req.body.amount,cur);
  const method=req.body.method||'CASH';
  if(!['CASH','BANK_TRANSFER','FIB','FASTPAY','ZAINCASH'].includes(method)) fail(400,'INVALID_METHOD','Select a supported payment method.');
  const ref=typeof req.body.reference==='string'?req.body.reference.trim():'';
  if(method!=='CASH'&&!ref) fail(400,'REFERENCE_REQUIRED','Bank or wallet receipt reference required.');
  await platformRate();
  const p=await leaseRepository.recordPayment(s.propertyId,s.leaseId,s.tenantId,s.id,paymentAmount,method,ref,a.id,cur,{allowConversion:false,idempotencyKey:'rental-rent:'+a.id+':'+key(req.body.requestKey)});
  const confirmed=await leaseRepository.confirmPayment(p.id,a.id,ref?{referenceNumber:ref}:undefined);
  await commissionService.postCommissionForPayment(p.id,a.id,a.roles[0]);
  res.json(confirmed);
}));
router.post('/payments/:id/confirm',h(async(req,res,a)=>{
  const [p]=await db.select().from(paymentRecords).where(eq(paymentRecords.id,req.params.id)).limit(1);
  if(!p) fail(404,'NOT_FOUND','Payment not found.');
  await mustAccess(a,p.propertyId,'manage');
  if(req.body.confirm!==true) fail(400,'CONFIRMATION_REQUIRED','Confirm actual payment receipt.');
  const ref=p.referenceNumber||'';
  if(p.paymentMethod!=='CASH'&&!ref) fail(400,'REFERENCE_REQUIRED','A verified transaction reference is required.');
  await platformRate();
  const payment=await leaseRepository.confirmPayment(p.id,a.id);
  await commissionService.postCommissionForPayment(p.id,a.id,a.roles[0]);
  res.json(payment);
}));
router.post('/leases/:id/services',h(async(req,res,a)=>{
  const l=await getLease(req.params.id); await mustAccess(a,l.propertyId,'manage');
  if(!activeLease(l)) fail(409,'INACTIVE_LEASE','Only active contracts support service bills.');
  const b=req.body;
  if(!['ELECTRICITY','WATER','SECURITY'].includes(b.type)) fail(400,'INVALID_SERVICE','Choose electricity, water or security.');
  const period=String(b.period||'');
  if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(period) || period<l.startDate.slice(0,7)||period>l.endDate.slice(0,7)) fail(400,'INVALID_PERIOD','Choose a billing month within the contract.');
  const dueDate=date(b.dueDate);
  const billAmount=amount(b.amount,currencyOf(l));
  const tenantId=await primaryTenant(l.id);
  const bill=await db.transaction(async tx=>{
    await tx.select().from(leases).where(eq(leases.id,l.id)).for('update');
    const [existing]=await tx.select().from(utilityBills).where(and(eq(utilityBills.leaseId,l.id),eq(utilityBills.type,b.type),sql`left(${utilityBills.billingDate},7)=${period}`)).limit(1);
    if(existing) fail(409,'ALREADY_BILLED','This service has already been billed for the selected month.');
    const [newBill]=await tx.insert(utilityBills).values({propertyId:l.propertyId,leaseId:l.id,unitId:l.unitId,tenantId,type:b.type,description:typeof b.description==='string'?b.description.slice(0,500):null,amount:String(billAmount),outstandingAmount:String(billAmount),status:'UNPAID',billingDate:period+'-01',dueDate}).returning();
    await audit(tx,a,'MONTHLY_SERVICE_BILLED','UtilityBill',newBill.id,{period,type:b.type,amount:billAmount});
    return newBill;
  });
  res.status(201).json(bill);
}));
router.post('/services/:id/collect',h(async(req,res,a)=>{
  const [b]=await db.select().from(utilityBills).where(eq(utilityBills.id,req.params.id)).limit(1);
  if(!b||!b.tenantId) fail(404,'NOT_FOUND','Tenant service bill not found.');
  const {prop}=await mustAccess(a,b.propertyId,'manage');
  if(req.body.confirm!==true) fail(400,'CONFIRMATION_REQUIRED','Confirm payment has been received.');
  // Cash collection records actual receipt; no payment gateway is simulated.
  if(req.body.method&&req.body.method!=='CASH') fail(400,'INVALID_METHOD','Service collection currently supports confirmed cash only.');
  const l=b.leaseId?await getLease(b.leaseId):null;
  res.json(await utilityBillRepository.payBill(b.id,amount(req.body.amount,l?currencyOf(l):prop.currency||'IQD'),'CASH',b.tenantId,a.id,'rental-service:'+a.id+':'+key(req.body.requestKey)));
}));
router.post('/fees/:id/collect',h(async(req,res,a)=>{
  const [fee]=await db.select().from(feeCharges).where(eq(feeCharges.id,req.params.id)).limit(1);
  if(!fee||!fee.leaseId) fail(404,'NOT_FOUND','Processing fee not found.');
  const rights=await mustAccess(a,fee.propertyId,'manage');
  if(rights.assign&&!isAdmin(a)) fail(403,'FORBIDDEN','Fees must be confirmed by an authorized agent or system administrator.');
  if(req.body.confirm!==true) fail(400,'CONFIRMATION_REQUIRED','Confirm payment has been received.');
  const [obl]=await db.select().from(feeChargeObligations).where(eq(feeChargeObligations.chargeId,fee.id)).limit(1);
  if(!obl?.payerUserId) fail(409,'PAYER_REQUIRED','Fee has no identified payer.');
  res.json(await recordCollection(a,fee.leaseId,{amount:amount(req.body.amount,fee.currency),payerUserId:obl.payerUserId,chargeIds:[fee.id],idempotencyKey:key(req.body.requestKey),paymentMethod:'CASH'}));
}));
export default router;
