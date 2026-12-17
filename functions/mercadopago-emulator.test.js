// A fixed Firestore emulator and mocked Mercado Pago prevent cloud or financial writes.
process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
process.env.GCLOUD_PROJECT = 'demo-doceria-checkout';
const {test,after} = require('node:test');
const assert = require('node:assert/strict');
const {createHash,createHmac} = require('node:crypto');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {initializeTestEnvironment,assertFails,assertSucceeds} = require('@firebase/rules-unit-testing');
const {doc,getDoc,setDoc,updateDoc} = require('firebase/firestore');
const admin = require('firebase-admin');
const {createMercadoPagoPayments} = require('./mercadopago-payments');
const {createOnlinePaymentSettings} = require('./online-payment-settings');
const {createPaymentSettings} = require('./payment-settings');
const {createPaymentService} = require('./checkout-payment');
const {claimOnlineOrderNotification} = require('./checkout-notification');
const {DEV_PROJECT,STORES} = require('./mercadopago-credentials');
const {fakeId,orderFixture}=require('./mercadopago.test-fixture');

const app = admin.initializeApp({projectId:'demo-doceria-checkout'},'mercadopago-local');
const firestore = app.firestore();
// Expose the DEV guard only to the application. The database client still sends
// all reads and writes to the demo project's loopback emulator.
const db = {projectId:DEV_PROJECT,doc:firestore.doc.bind(firestore),collection:firestore.collection.bind(firestore),
  runTransaction:firestore.runTransaction.bind(firestore)};
after(()=>app.delete());
const [matriz,garavelo] = Object.keys(STORES);
const merchant = {
  [matriz]:{collectorId:'9151',applicationId:'3151',version:'1',webhookSecret:'fake-signature-matriz'},
  [garavelo]:{collectorId:'9152',applicationId:'3152',version:'2',webhookSecret:'fake-signature-garavelo'},
};
const credentials = {
  read:async (store,version)=>{if (version!=null) assert.equal(version,merchant[store].version); return merchant[store];},
  forNewPayment:async store=>merchant[store],
};
const stamp = millis=>admin.firestore.Timestamp.fromMillis(millis);
const digest = value=>createHash('sha256').update(value).digest('hex');
const fixedTime = Date.now();
let sequence = 4000;

async function fixture(name, storeId=matriz) {
  const id=digest('mercadopago-local:'+name);
  const settings=merchant[storeId];
  const n=++sequence;
  const providerId=fakeId('ORDTST',n);
  const raw=orderFixture({reference:id,settings,n,status:'processed',detail:'accredited',now:fixedTime});
  const approved=structuredClone(raw);
  const order=db.doc('lojas/'+storeId+'/pedidos/'+id);
  const stock=db.doc('lojas/'+storeId+'/produtos/'+id);
  const coupon=db.doc('lojas/'+storeId+'/configuracoes/config/cupons/'+id);
  const customer=db.doc('clientes/mp-'+id);
  const payment=db.doc('checkoutPayments/'+id);
  const context=db.doc('checkoutPayments/_identity/contexts/'+digest(name));
  const ownerUid='owner-'+name;
  await Promise.all([order.set({lojaId:storeId,paymentId:id,ownerUid,total:10,subtotal:12,desconto:2,valorFrete:0,
    itens:[{produtoId:id,nome:'Bolo',quantity:2,preco:6}],order_status:'PENDING',payment_status:'PENDING',
    paymentProvider:'mercadopago',paymentEnvironment:'test'}),
  stock.set({estoque:5}),coupon.set({reservados:1,usos:0}),customer.set({cuponsReservados:['LOCAL']}),
  context.set({mode:'strong_auth',ownerUid,customerId:customer.id,storeId,revision:1,expiresAt:fixedTime+120000}),
  payment.set({
    storeId,orderId:id,orderPath:order.path,ownerUid,paymentProvider:'mercadopago',paymentEnvironment:'test',amount:1000,
    payment_status:'PENDING',expiresAt:stamp(fixedTime+120000),mercadoPago:{
      contract:'orders',version:settings.version,collectorId:settings.collectorId,applicationId:settings.applicationId,orderId:providerId,
    },checkoutIdentity:{mode:'strong_auth',contextPath:context.path,customerId:customer.id,revision:1},
    reservation:{state:'HELD',stock:[{path:stock.path,quantity:2}],couponPath:coupon.path,couponCode:'LOCAL',customerPath:customer.path},
  })]);
  const checked=[];
  const provider={
    verifyAccount:async config=>{assert.equal(config,settings);},
    create:async (body,config)=>{
      assert.equal(config,settings);assert.equal(body.external_reference,id);
      return orderFixture({reference:id,settings,n,now:fixedTime});
    },
    getOrder:async (candidate,config)=>{assert.equal(candidate,providerId);checked.push(config.collectorId);return structuredClone(raw);},
    findOrder:async ()=>null,
  };
  const clock={now:fixedTime};
  const service=createMercadoPagoPayments({db,admin,provider,credentials,now:()=>clock.now});
  const requestId='req-'+providerId, ts=String(fixedTime);
  const hmac=createHmac('sha256',settings.webhookSecret).update('id:'+providerId.toLowerCase()+';request-id:'+requestId+';ts:'+ts+';').digest('hex');
  const signal={storeId,id:providerId,topic:'order',body:{type:'order',data:{id:providerId},
    application_id:settings.applicationId,user_id:settings.collectorId,live_mode:false},requestId,signature:'ts='+ts+',v1='+hmac};
  const receipts=()=>db.collection('checkoutReceipts').where('paymentId','==',id).get();
  const router=createPaymentService({db,admin,mercadoPago:service,now:()=>clock.now,provider:{
    create:async ()=>{throw new Error('Wrong checkout adapter');},check:async ()=>{throw new Error('Wrong reconciliation adapter');},
  }});
  return {id,providerId,order,stock,coupon,customer,payment,ownerUid,signal,service,checked,raw,approved,provider,router,receipts,clock};
}

test('verified approvals remain isolated and atomically consume each reservation once', async ()=>{
  for (const store of [matriz,garavelo]) {
    const f=await fixture('approval-'+store,store);
    await Promise.all([f.service.webhook(f.signal),f.service.webhook(f.signal)]);
    const order=(await f.order.get()).data();
    assert.equal(order.payment_status,'PAID');
    assert.equal(order.order_status,'CONFIRMED');
    assert.equal(order.paymentMethod,'PIX');
    assert.equal(order.paymentMethodSource,'provider/mercadopago');
    assert.equal((await f.receipts()).size,1);
    assert.equal((await f.stock.get()).get('estoque'),5);
    assert.equal((await f.coupon.get()).get('usos'),1);
    assert.deepEqual((await f.customer.get()).get('cuponsUsados'),['LOCAL']);
    assert.equal((await f.payment.get()).get('reservation.state'),'CONSUMED');
    assert.equal(new Set(f.checked).size,1);
    assert.equal(f.checked[0],merchant[store].collectorId);
    assert.deepEqual((await Promise.all([1,2].map(()=>claimOnlineOrderNotification({db,admin,orderRef:f.order,paymentId:f.id})))).sort(),[false,true]);
    await assert.rejects(()=>f.router.reconcile({order_nsu:f.id,transaction_nsu:'wrong-adapter',slug:'local-invoice'}),{httpStatus:404});
    await assert.rejects(()=>f.router.financialEvents.lookup(store,f.id),{httpStatus:404});
    await assert.rejects(()=>f.router.status(f.id,'wrong-customer'),{httpStatus:404});
    await assert.rejects(()=>f.service.reconcileOrder(f.id,store===matriz?garavelo:matriz),{httpStatus:404});
  }
});

test('signature binds the order, seller, application and store before any financial effect',async()=>{
  const f=await fixture('invalid-proof');
  for (const patch of [{signature:null},{requestId:'other'},{storeId:garavelo},
    {body:{...f.signal.body,application_id:'8400'}}]) {
    await assert.rejects(()=>f.service.webhook({...f.signal,...patch}),{httpStatus:401});
  }
  await assert.rejects(()=>f.service.webhook({...f.signal,body:{...f.signal.body,live_mode:true}}),{httpStatus:400});
  assert.deepEqual(f.checked,[]);
  for (const patch of [{user_id:merchant[garavelo].collectorId},{integration_data:{application_id:'8400'}},
    {id:fakeId('ORDTST',9999)},{external_reference:'b'.repeat(64)},{currency:'USD'},{total_amount:'1.00'}]) {
    Object.assign(f.raw,patch);
    await assert.rejects(()=>f.service.webhook(f.signal),error=>[404,409].includes(error.httpStatus));
    Object.assign(f.raw,structuredClone(f.approved));
  }
  assert.equal((await f.order.get()).get('payment_status'),'PENDING');
  assert.equal((await f.receipts()).size,0);
});

test('current signing secret can reconcile the same application after token rotation',async()=>{
  const f=await fixture('rotation');
  const old=merchant[matriz];
  const current={...old,version:'3',webhookSecret:'rotated-test-signature'};
  const service=createMercadoPagoPayments({db,admin,provider:f.provider,credentials:{read:async()=>current},now:()=>fixedTime});
  await assert.rejects(()=>service.webhook(f.signal),{httpStatus:401});
  const ts=String(fixedTime);
  const v1=createHmac('sha256',current.webhookSecret).update(
    'id:'+f.providerId.toLowerCase()+';request-id:'+f.signal.requestId+';ts:'+ts+';',
  ).digest('hex');
  assert.equal((await service.webhook({...f.signal,signature:'ts='+ts+',v1='+v1})).payment_status,'PAID');
  assert.equal((await f.payment.get()).get('mercadoPago.version'),old.version);
});

test('one credited transaction cannot settle two canonical orders',async()=>{
  const first=await fixture('linked-once-first');
  const second=await fixture('linked-once-second');
  second.raw.transactions.payments[0].id=first.raw.transactions.payments[0].id;
  await first.service.webhook(first.signal);
  const result=await second.service.webhook(second.signal);
  assert.equal(result.payment_status,'PENDING');
  assert.equal(result.requiresReview,true);
  assert.equal((await second.payment.get()).get('reviewReason'),'MP_DUPLICATE_PROVIDER_PAYMENT');
  assert.equal((await second.coupon.get()).get('usos'),0);
});

test('transient transaction failure leaves the webhook safe to retry', async ()=>{
  const f=await fixture('transient-firestore');
  let failed=false;
  const flaky={...db,runTransaction:async callback=>{
    if(!failed) {failed=true;throw Object.assign(new Error('Temporary emulator fixture'),{code:14});}
    return db.runTransaction(callback);
  }};
  const service=createMercadoPagoPayments({db:flaky,admin,credentials,provider:f.provider,now:()=>fixedTime});
  await assert.rejects(()=>service.webhook(f.signal),{code:14});
  assert.equal((await f.order.get()).get('payment_status'),'PENDING');
  assert.equal((await f.receipts()).size,0);
  assert.equal((await service.webhook(f.signal)).payment_status,'PAID');
  assert.equal((await f.receipts()).size,1);
});

test('incomplete settlement and unsupported balance cannot fulfil an order',async()=>{
  for (const name of ['partial-value','balance','multiple-approved']) {
    const f=await fixture('mismatch-'+name);
    const transactions=f.raw.transactions.payments;
    if (name==='partial-value') transactions[0].paid_amount='1.00';
    if (name==='balance') transactions[0].payment_method={id:'account_money',type:'account_money'};
    if (name==='multiple-approved') transactions.push({...transactions[0],id:fakeId('PAY',9800)});
    await f.service.webhook(f.signal);
    assert.equal((await f.order.get()).get('requiresReview'),true);
    assert.notEqual((await f.order.get()).get('order_status'),'CONFIRMED');
    assert.equal((await f.coupon.get()).get('usos'),0);
    assert.equal((await f.receipts()).docs[0].get('outcome'),'REVIEW');
  }
});

test('rejects stale financial observations and distinguishes partial refunds, disputes and full refunds',async()=>{
  const f=await fixture('updates');
  const push=async (change,offset)=>{
    Object.assign(f.raw,change,{last_updated_date:new Date(fixedTime+offset).toISOString()});
    await f.service.webhook(f.signal);
    return (await f.payment.get()).data();
  };
  assert.equal((await push({status:'failed',status_detail:'rejected_by_issuer',transactions:{}},0)).providerPaymentStatus,'REJECTED');
  assert.equal((await push({status:'processing',status_detail:'in_process'},1000)).providerPaymentStatus,'IN_PROCESS');
  assert.equal((await push(f.approved,2000)).payment_status,'PAID');
  const primary=f.approved.transactions.payments[0];
  const refundFor=(amount,n)=>({id:fakeId('REF',n),amount,transaction_id:primary.id,status:'processed'});
  const partial=await push({status_detail:'partially_refunded',
    transactions:{payments:[{...primary,status_detail:'partially_refunded'}],refunds:[refundFor('3.00',1)]}},3000);
  assert.equal(partial.providerPaymentStatus,'PARTIALLY_REFUNDED');
  assert.equal(partial.payment_status,'PAID');
  const disputed=await push({transactions:{payments:[primary],chargebacks:[{status:'in_process',transaction_id:primary.id}]}},4000);
  assert.equal(disputed.providerPaymentStatus,'DISPUTED');
  const refund=await push({status:'refunded',status_detail:'refunded',transactions:{
    payments:[{...primary,status:'refunded',status_detail:'refunded'}],refunds:[refundFor('3.00',1),refundFor('7.00',2)],
  }},5000);
  assert.equal(refund.payment_status,'REFUNDED');
  assert.equal((await push(f.approved,1000)).payment_status,'REFUNDED');
  assert.equal((await push(f.approved,6000)).payment_status,'REFUNDED');
  assert.equal((await (await f.receipts()).docs[0].ref.collection('events').get()).size,6);
  assert.equal((await f.coupon.get()).get('usos'),1);
});

test('first verified full refund releases the pending reservation only once',async()=>{
  const f=await fixture('refund-first');
  const transaction=f.raw.transactions.payments[0];
  transaction.status='refunded';transaction.status_detail='refunded';
  f.raw.status='refunded';f.raw.status_detail='refunded';
  f.raw.transactions.refunds=[{id:fakeId('REF',211),status:'processed',transaction_id:transaction.id,amount:'10.00'}];
  await Promise.all([f.service.webhook(f.signal),f.service.webhook(f.signal)]);
  assert.equal((await f.payment.get()).get('reservation.state'),'RELEASED');
  assert.equal((await f.stock.get()).get('estoque'),7);
  assert.equal((await f.coupon.get()).get('reservados'),0);
  assert.equal((await f.coupon.get()).get('usos'),0);
  assert.equal((await f.order.get()).get('payment_status'),'REFUNDED');
  assert.equal((await f.order.get()).get('order_status'),'CANCELLED');
});

test('after the retry deadline an ambiguous creation only searches the original reference',async()=>{
  const f=await fixture('retry-cutoff');
  await f.payment.update({'mercadoPago.orderId':admin.firestore.FieldValue.delete()});
  let posts=0,lookups=0;
  f.provider.create=async ()=>{posts++; throw Object.assign(new Error('timeout'),{httpStatus:503});};
  f.provider.findOrder=async ()=>{lookups++;return null;};
  await assert.rejects(()=>f.router.start(f.id,f.ownerUid),{httpStatus:503});
  const saved=(await f.payment.get()).get('mercadoPago.attempt');
  const expires=(await f.payment.get()).get('expiresAt').toMillis();
  const ttl=Number(JSON.parse(saved.requestBody).expiration_time.match(/^PT(\d+)S$/)[1]);
  assert.ok(saved.deadline+ttl*1000<expires);
  f.clock.now=saved.deadline+1;
  await assert.rejects(()=>f.router.start(f.id,f.ownerUid),{httpStatus:409});
  assert.equal(posts,1);
  assert.equal(lookups,1);
});

test('timeout and duplicate start reuse the persisted UUID and payload across provider switch',async()=>{
  const f=await fixture('timeout');
  await f.payment.update({'mercadoPago.orderId':admin.firestore.FieldValue.delete()});
  const inbound=[];
  const create=f.provider.create;
  f.provider.create=async (payload,settings,key)=>{
    const saved=(await f.payment.get()).get('mercadoPago.attempt');
    assert.equal(saved.key,key);
    assert.equal(saved.requestBody,JSON.stringify(payload));
    inbound.push({payload,key});
    if (inbound.length===1) throw Object.assign(new Error('timeout'),{httpStatus:503});
    return create(payload,settings);
  };
  const replies=await Promise.allSettled([f.router.start(f.id,f.ownerUid),f.router.start(f.id,f.ownerUid)]);
  assert.equal(replies.every(reply=>reply.status==='rejected'),true);
  assert.equal(inbound.length,1);
  assert.equal((await f.payment.get()).get('linkState'),'RECONCILIATION_REQUIRED');
  await assert.rejects(()=>f.router.start(f.id,f.ownerUid),{httpStatus:409});
  f.clock.now+=2500;
  await db.doc('lojas/'+matriz+'/configuracoesInternas/onlinePayment').set({provider:'infinitepay'});
  assert.equal((await f.router.start(f.id,f.ownerUid)).paymentProvider,'mercadopago');
  assert.equal(inbound.length,2);
  assert.deepEqual(inbound[0],inbound[1]);
});

test('idempotency conflict uses lookup exclusively and pins the recovered order',async()=>{
  const f=await fixture('conflict');
  await f.payment.update({'mercadoPago.orderId':admin.firestore.FieldValue.delete()});
  let posts=0;
  f.provider.create=async ()=>{posts++;throw Object.assign(new Error('conflict'),{providerStatus:409});};
  await assert.rejects(()=>f.router.start(f.id,f.ownerUid),{code:'MP_ORDER_NOT_PAYABLE'});
  f.clock.now+=31000;
  f.provider.findOrder=async ()=>({...f.raw,status:'created',status_detail:'created',total_paid_amount:'0.00',transactions:{}});
  const recovered=await f.router.start(f.id,f.ownerUid);
  assert.equal(recovered.checkoutUrl,f.raw.checkout_url);
  assert.equal(posts,1);
  assert.equal((await f.payment.get()).get('mercadoPago.orderId'),f.providerId);
});

test('historical non-Orders data are visible in review and do not initiate checkout',async()=>{
  const f=await fixture('historical');
  await f.payment.update({'mercadoPago.contract':admin.firestore.FieldValue.delete(),checkoutUrl:f.raw.checkout_url});
  assert.equal((await f.router.status(f.id,f.ownerUid)).requiresReview,true);
  assert.equal((await f.router.status(f.id,f.ownerUid)).checkoutUrl,null);
  await assert.rejects(()=>f.router.start(f.id,f.ownerUid),{httpStatus:409});
  await assert.rejects(()=>f.service.reconcileOrder(f.id,matriz),{httpStatus:404});
  assert.deepEqual(f.checked,[]);
});

test('authorized consultation uses the stored reference and verified order',async()=>{
  const f=await fixture('return');
  Object.assign(f.raw,{status:'created',status_detail:'created',transactions:{}});
  assert.equal((await f.service.reconcileOrder(f.id,matriz)).payment_status,'PENDING');
  Object.assign(f.raw,f.approved,{last_updated_date:new Date(fixedTime+1000).toISOString()});
  assert.equal((await f.service.reconcileOrder(f.id,matriz)).payment_status,'PENDING');
  await f.payment.update({'mercadoPago.nextCheckAt':0});
  assert.equal((await f.service.reconcileOrder(f.id,matriz)).payment_status,'PAID');
});

test('scheduled reconciliation revisits bounded pending attempts and backs off on API failures', async ()=>{
  const f=await fixture('scheduled');
  await f.payment.update({'mercadoPago.reconcileDueAt':fixedTime-1});
  const original=f.provider.getOrder;
  f.provider.getOrder=async ()=>{throw new Error('temporary outage');};
  assert.ok((await f.service.reconcileDue()).failed >= 1);
  const first=(await f.payment.get()).data();
  assert.equal(first.mercadoPago.checkFailures,1);
  assert.ok(first.mercadoPago.reconcileDueAt > fixedTime);
  f.provider.getOrder=original;
  await f.payment.update({'mercadoPago.reconcileDueAt':fixedTime-1,'mercadoPago.nextCheckAt':0});
  await f.service.reconcileDue();
  const second=(await f.payment.get()).data();
  assert.equal(second.payment_status,'PAID');
  assert.ok(second.mercadoPago.reconcileDueAt>fixedTime);
});

test('Firestore rules prevent forged provider snapshots and private access by SDK', async ()=>{
  const env=await initializeTestEnvironment({projectId:'demo-doceria-checkout',
    firestore:{host:'127.0.0.1',port:8080,rules:readFileSync(join(__dirname,'../firestore.rules'),'utf8')}});
  try {
    const uid='mp-rules-manager';
    await db.doc('users/'+uid).set({role:'dono',ativo:true,lojaIds:[matriz],permissions:{pedidos:true}});
    await db.doc('lojas/'+matriz).set({ativo:true});
    await db.doc('lojas/'+matriz+'/pedidos/mp-rules-offline').set({lojaId:matriz,status:'Pendente'});
    const f=await fixture('rules');
    const staff=env.authenticatedContext(uid).firestore();
    await assertSucceeds(updateDoc(doc(staff,'lojas/'+matriz+'/pedidos/mp-rules-offline'),{status:'Em Produção'}));
    for (const update of [{paymentProvider:'mercadopago'},{paymentEnvironment:'test'},{providerPaymentStatus:'PAID'}]) {
      await assertFails(updateDoc(doc(staff,'lojas/'+matriz+'/pedidos/mp-rules-offline'),update));
      await assertFails(updateDoc(doc(staff,f.order.path),update));
    }
    await assertFails(getDoc(doc(staff,f.payment.path)));
    await assertFails(setDoc(doc(staff,'lojas/'+matriz+'/configuracoesInternas/onlinePayment'),{provider:'mercadopago'}));
  } finally {await env.cleanup();}
});

test('payment provider setting is authorized and audited per store across both combinations', async ()=>{
  const owner='mp-owner',cashier='mp-cashier',manager='mp-manager';
  for (const store of [matriz,garavelo]) await db.doc('lojas/'+store).set({nome:store});
  await db.doc('users/'+owner).set({role:'dono',ativo:true,lojaIds:[]});
  await db.doc('users/'+cashier).set({role:'operador',ativo:true,lojaIds:[matriz]});
  await db.doc('users/'+manager).set({role:'gerente',ativo:true,lojaIds:[matriz]});
  const mockAdmin={auth:()=>({getUser:async ()=>({disabled:false})})};
  const auth=createPaymentSettings({db,admin:mockAdmin,normalizeRole:role=>role,extractStoreIds:profile=>profile?.lojaIds || []});
  const settings=createOnlinePaymentSettings({db,admin:mockAdmin,authorization:auth,mercadoPago:{readiness:async storeId=>({state:'READY',collectorId:merchant[storeId].collectorId})}});
  const change=(uid,storeId,provider,expectedVersion=0)=>settings.save({auth:{uid},data:{storeId,provider,expectedVersion}});
  await assert.rejects(()=>change(cashier,matriz,'mercadopago'),{code:'permission-denied'});
  await assert.rejects(()=>change(manager,matriz,'mercadopago'),{code:'permission-denied'});
  await assert.rejects(()=>change(manager,garavelo,'mercadopago'),{code:'permission-denied'});
  assert.equal((await change(owner,matriz,'infinitepay')).version,0);
  assert.equal((await change(owner,garavelo,'mercadopago')).version,1);
  assert.equal((await settings.get({auth:{uid:owner},data:{storeId:matriz}})).provider,'infinitepay');
  assert.equal((await settings.get({auth:{uid:owner},data:{storeId:garavelo}})).provider,'mercadopago');
  assert.equal((await change(owner,matriz,'mercadopago')).version,1);
  assert.equal((await change(owner,garavelo,'infinitepay',1)).version,2);
  assert.equal((await settings.get({auth:{uid:owner},data:{storeId:matriz}})).provider,'mercadopago');
  assert.equal((await settings.get({auth:{uid:owner},data:{storeId:garavelo}})).provider,'infinitepay');
  await assert.rejects(()=>change(owner,garavelo,'mercadopago',1),{code:'aborted'});
  const crossAccount=createOnlinePaymentSettings({db,admin:mockAdmin,authorization:auth,mercadoPago:{
    readiness:async ()=>({state:'READY',collectorId:merchant[matriz].collectorId}),
  }});
  await assert.rejects(()=>crossAccount.save({auth:{uid:owner},data:{storeId:garavelo,provider:'mercadopago',expectedVersion:2}}),
    {code:'failed-precondition'});
  const audits=await db.collection('auditLogs').where('action','==','online_payment.provider.updated').get();
  assert.equal(audits.size,3);
});
