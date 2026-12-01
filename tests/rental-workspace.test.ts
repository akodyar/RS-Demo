import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import { injectPgliteMock } from './setup-pglite.js';

async function main() {
  const pg=await injectPgliteMock();
  const { db } = await import('../src/db/index.js');
  const s=await import('../src/db/schema.js');
  const {eq}=await import('drizzle-orm');
  const {default:router}=await import('../src/server/routes/rental-workspace.js');
  const roles:Record<string,string[]>={admin:['PLATFORM_ADMIN'],owner:['PROPERTY_OWNER'],leasing:['AGENT_BROKER'],manager:['AGENT_BROKER'],other:['AGENT_BROKER'],tenant:['TENANT'],stranger:['TENANT']};
  for(const [id,r] of Object.entries(roles)) await db.insert(s.users).values({id,email:id+'@test.invalid',firstName:id,lastName:'Synthetic',roles:r,isActive:true});
  for(const id of ['leasing','manager','other']) await db.insert(s.agentProfiles).values({userId:id,displayName:id,status:'ACTIVE'});
  const app=express();app.use(express.json());app.use((req:any,_res,next)=>{const id=req.header('x-test-user');if(id&&roles[id])req.user={id,roles:roles[id],activeRole:roles[id][0]};next()});app.use('/r',router);
  const call=(method:'get'|'post'|'put',path:string,user:string,body?:any)=>{let r=request(app)[method]('/r'+path).set('x-test-user',user);return body?r.send(body):r};
  const post=(path:string,user:string,b:any)=>call('post',path,user,b);
  const put=(path:string,user:string,b:any)=>call('put',path,user,b);
  const get=(path:string,user:string)=>call('get',path,user);
  const ok=async (q:PromiseLike<any>,status=200)=>{const x=await q;assert.equal(x.status,status,JSON.stringify(x.body));return x.body};
  try{
    await ok(put('/system-fee','owner',{rate:.03}),403);
    await ok(put('/system-fee','admin',{rate:.03}));
    const prop=await ok(post('/properties','owner',{name:'Synthetic apartment',type:'APARTMENT',city:'Test city',street:'Test street',currency:'IQD',requestKey:'test_prop_123'}),201);
    await ok(post('/properties/'+prop.id+'/advertisements','owner',{title:'Test rental',price:100000,currency:'IQD'}),403);
    await ok(post('/properties/'+prop.id+'/verify','admin',{confirm:true}));
    await ok(put('/properties/'+prop.id+'/roles','owner',{leasing:{kind:'AGENT',userId:'leasing'},management:{kind:'AGENT',userId:'manager'}}));
    let data=await ok(get('/dashboard','leasing'));assert.equal(data.properties.length,1);assert.equal(data.properties[0].permissions.lease,true);assert.equal(data.properties[0].permissions.manage,false);
    data=await ok(get('/dashboard','manager'));assert.equal(data.properties[0].permissions.manage,true);assert.equal(data.properties[0].permissions.lease,false);
    assert.equal((await ok(get('/dashboard','other'))).properties.length,0);
    await ok(post('/properties/'+prop.id+'/advertisements','manager',{title:'Test rental',price:100000,currency:'IQD'}),403);
    const ad=await ok(post('/properties/'+prop.id+'/advertisements','leasing',{title:'Test rental',price:100000,currency:'IQD'}),201);
    assert.equal((await ok(get('/advertisements',''))).items.length,1);
    const application=await ok(post('/advertisements/'+ad.id+'/apply','tenant',{notes:'I would like to rent'}),201);
    await ok(post('/applications/'+application.id+'/review','other',{decision:'APPROVED'}),403);
    await ok(post('/applications/'+application.id+'/review','leasing',{decision:'APPROVED'}));
    const l=await ok(post('/properties/'+prop.id+'/contracts','leasing',{applicationId:application.id,startDate:'2026-11-01',endDate:'2027-02-01',rentAmount:100000,currency:'IQD',contractRate:.05,rentRate:.02,serviceRate:.01}),201);
    assert.equal(l.status,'PENDING_APPROVAL');
    await ok(post('/contracts/'+l.id+'/accept','tenant',{}),403);
    await ok(post('/contracts/'+l.id+'/decision','other',{decision:'APPROVE'}),403);
    await ok(post('/contracts/'+l.id+'/decision','owner',{decision:'APPROVE'}));
    await ok(post('/contracts/'+l.id+'/accept','stranger',{}),403);
    await ok(post('/contracts/'+l.id+'/accept','tenant',{}));
    assert.equal((await ok(get('/advertisements',''))).items.length,0);
    data=await ok(get('/dashboard','owner'));let p=data.properties[0];assert.equal(p.schedules.length,3);assert.equal(p.fees.length,2);assert.equal(p.fees.reduce((n:number,f:any)=>n+Number(f.chargeAmount),0),8000);
    const schedule=p.schedules[0];
    await ok(post('/rent/'+schedule.id+'/collect','leasing',{amount:50000,confirm:true,requestKey:'rent_test_1'}),403);
    await ok(post('/rent/'+schedule.id+'/collect','manager',{amount:50000,confirm:true,requestKey:'rent_test_1'}));
    await ok(post('/rent/'+schedule.id+'/collect','manager',{amount:50000,confirm:true,requestKey:'rent_test_1'}));
    data=await ok(get('/dashboard','owner'));p=data.properties[0];assert.equal(Number(p.schedules[0].paidAmount),50000);assert.equal(p.payments.length,1);assert.equal(p.rentFees.length,1);assert.equal(Number(p.rentFees[0].commissionAmount),1500);
    assert.equal(Number(p.fees.find((f:any)=>f.code==='RENT_PAYMENT_PROCESSING').chargeAmount),1000);
    await ok(post('/rent/'+schedule.id+'/collect','manager',{amount:60000,confirm:true,requestKey:'rent_test_2'}),400);
    const bill=await ok(post('/leases/'+l.id+'/services','manager',{type:'ELECTRICITY',period:'2026-11',dueDate:'2026-11-30',amount:15000}),201);
    await ok(post('/leases/'+l.id+'/services','manager',{type:'ELECTRICITY',period:'2026-11',dueDate:'2026-11-30',amount:15000}),409);
    await ok(post('/services/'+bill.id+'/collect','manager',{amount:5000,confirm:true,requestKey:'service_test_1'}));
    await ok(post('/services/'+bill.id+'/collect','manager',{amount:5000,confirm:true,requestKey:'service_test_1'}));
    data=await ok(get('/dashboard','owner'));p=data.properties[0];assert.equal(Number(p.bills[0].outstandingAmount),10000);assert.equal(p.fees.filter((f:any)=>f.code==='SERVICE_PAYMENT_PROCESSING').length,1);
    const fee=p.fees.find((f:any)=>f.code==='SERVICE_PAYMENT_PROCESSING');
    await ok(post('/fees/'+fee.id+'/collect','other',{amount:50,confirm:true,requestKey:'fee_test_1'}),403);
    await ok(post('/fees/'+fee.id+'/collect','manager',{amount:50,confirm:true,requestKey:'fee_test_1'}));
    data=await ok(get('/dashboard','tenant'));assert.equal(data.properties[0].fees.length,0);assert.equal(data.properties[0].contracts[0].rentalFeeTerms,undefined);assert.equal(Number(data.properties[0].bills[0].outstandingAmount),10000);
    assert.equal((await ok(get('/dashboard','stranger'))).properties.length,0);
    await ok(put('/system-fee','admin',{rate:.04}));
    await ok(post('/rent/'+schedule.id+'/collect','manager',{amount:50000,confirm:true,requestKey:'rent_test_3'}));
    data=await ok(get('/dashboard','owner'));p=data.properties[0];assert.equal(p.rentFees.reduce((n:number,f:any)=>n+Number(f.commissionAmount),0),3500);
    await ok(put('/properties/'+prop.id+'/roles','owner',{leasing:{kind:'OWNER'},management:{kind:'SYSTEM'}}));
    assert.equal((await ok(get('/dashboard','manager'))).properties.length,0);
    // An existing tenant can be rented to directly without a public advertisement.
    const second=await ok(post('/properties','owner',{name:'Direct rental',type:'HOUSE',city:'Test city',street:'Test street',currency:'USD',requestKey:'test_prop_456'}),201);
    await ok(post('/properties/'+second.id+'/verify','admin',{confirm:true}));
    const direct=await ok(post('/properties/'+second.id+'/contracts','owner',{tenantEmail:'stranger@test.invalid',confirmTenant:true,startDate:'2026-12-01',endDate:'2027-03-01',rentAmount:300,currency:'USD'}),201);
    assert.equal(direct.status,'PENDING_SIGNATURE');
    await ok(post('/contracts/'+direct.id+'/accept','stranger',{}));
    // Actual browser smoke test uses the real app, signed synthetic auth and the migrated isolated DB.
    if(process.env.RENTAL_BROWSER==='true'){
      process.env.SERVE_STATIC='true';
      const {createApp}=await import('../server.js');
      const {signAuthToken}=await import('../src/server/utils/auth.js');
      const {chromium}=await import('playwright');
      const live=await createApp();
      const server=live.listen(3000,'127.0.0.1');
      const browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH||undefined,args:['--no-sandbox']});
      try{
        const page=await browser.newPage({viewport:{width:1360,height:850}});
        const token=signAuthToken({id:'owner',email:'owner@test.invalid',roles:roles.owner,activeRole:'PROPERTY_OWNER',tokenVersion:1});
        await page.addInitScript((token)=>{localStorage.setItem('homehub_auth_token',token);localStorage.setItem('homehub_lang','en')},token);
        await page.goto('http://127.0.0.1:3000/owner',{waitUntil:'domcontentloaded'});
        await page.getByRole('heading',{name:'Rental workspace',exact:true}).waitFor({timeout:10000});
        await page.getByRole('button',{name:'Monthly bills',exact:true}).click({timeout:10000});
        await page.getByText('Electricity · 2026-11', {exact:false}).waitFor({timeout:10000});
        await page.getByRole('button',{name:'Properties',exact:true}).click();
        await page.getByRole('button',{name:'Assign responsibilities'}).first().click();
        await page.getByRole('dialog').waitFor({timeout:5000});
        await page.getByRole('button',{name:'Cancel',exact:true}).click();
        await page.setViewportSize({width:390,height:844});
        await page.getByRole('button',{name:'Overview',exact:true}).click();
        await page.locator('.rw-metrics').waitFor({timeout:5000});
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+2));
        await page.goto('http://127.0.0.1:3000/rentals',{waitUntil:'domcontentloaded'});
        await page.getByRole('heading',{name:'Find your next home'}).waitFor({timeout:10000});
        await page.getByRole('textbox',{name:'Search by title or city'}).fill('synthetic');
        console.log('PASS: Playwright signed-in desktop workspace navigation, actual billing data, assignment dialog, mobile overflow check, public rental search.');
      }finally{await browser.close();await new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve()));}
    }
    console.log('PASS: rental-only listing, independent delegated permissions, tenant application, owner approval, tenant signature, rent and service balances, fees, replay, global rate update, revocation, tenant privacy.');
  }finally{await pg.close()}
}
main().then(()=>process.exit(0)).catch(e=>{console.error(e);process.exit(1)});
