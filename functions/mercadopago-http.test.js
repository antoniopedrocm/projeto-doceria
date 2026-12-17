// This test goes through the public Express routes. The only remote-contract
// boundary is a mock and the underlying Auth/Firestore clients use loopback.
process.env.FIRESTORE_EMULATOR_HOST='127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST='127.0.0.1:9099';
process.env.GCLOUD_PROJECT='demo-doceria-checkout';
process.env.FUNCTIONS_EMULATOR='true';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {randomUUID,createHmac}=require('node:crypto');
const admin=require('firebase-admin');
const {SecretManagerServiceClient}=require('@google-cloud/secret-manager');
const {DEV_PROJECT,STORES,collectorRef}=require('./mercadopago-credentials');
const {digest}=require('./checkout-auth');
const {seedRegistry}=require('./customer-registry.test-fixture');
const {orderFixture}=require('./mercadopago.test-fixture');

const originalFirestore=admin.firestore;
const firestoreMock=Object.assign((...args)=>new Proxy(originalFirestore(...args),{
  get(target,key){
    if (key==='projectId') return DEV_PROJECT;
    const value=Reflect.get(target,key,target);
    return typeof value==='function'?value.bind(target):value;
  },
}),originalFirestore);
Object.defineProperty(admin,'firestore',{configurable:true,value:firestoreMock});
const originalFetch=global.fetch;
const originalAccess=SecretManagerServiceClient.prototype.accessSecretVersion;
const [matriz,garavelo]=Object.keys(STORES);
const credentials=Object.fromEntries([matriz,garavelo].map((storeId,index)=>[storeId,{
  storeId,environment:'test',collectorId:String(8001+index),applicationId:String(9001+index),
  accessToken:'APP_USR-LOCAL_ONLY_SELLER_'+index,webhookSecret:'webhook-mock-only-store-'+index,
}]));
const created=new Map();
const settled=new Map();
const netCalls=[];
SecretManagerServiceClient.prototype.accessSecretVersion=async ({name})=>{
  const storeId=Object.keys(STORES).find(store=>name.includes('/'+STORES[store]+'/versions/'));
  assert.ok(storeId);
  const normalized=name.replace('/latest','/1');
  assert.equal(normalized,'projects/'+DEV_PROJECT+'/secrets/'+STORES[storeId]+'/versions/1');
  return [{name:normalized,payload:{data:Buffer.from(JSON.stringify(credentials[storeId]))}}];
};
global.fetch=async (raw,options)=>{
  const url=new URL(String(raw));
  if (url.hostname==='127.0.0.1') return originalFetch(raw,options);
  assert.equal(url.hostname,'api.mercadopago.com');
  const settings=Object.values(credentials).find(candidate=>options.headers.Authorization==='Bearer '+candidate.accessToken);
  assert.ok(settings);
  const storeId=settings.storeId;
  netCalls.push({storeId,path:url.pathname});
  if (url.pathname==='/users/me') return Response.json({id:settings.collectorId,site_id:'MLB',tags:['test_user']});
  if (url.pathname==='/v1/orders' && options.method==='POST') {
    const body=JSON.parse(options.body);
    assert.equal(created.has(body.external_reference),false,'Uma order por compra canônica');
    assert.match(options.headers['X-Idempotency-Key'],/^[a-f0-9-]{36}$/);
    assert.equal(body.type,'online');
    assert.equal(body.processing_mode,'manual');
    assert.equal(body.total_amount,'10.00');
    assert.ok(body.config.online.success_url.endsWith(body.external_reference));
    assert.equal(Object.hasOwn(body,'notification_url'),false);
    const n=created.size+1;
    const remote=orderFixture({reference:body.external_reference,settings,n});
    created.set(body.external_reference,{n,storeId,remote});
    return Response.json(remote,{status:201});
  }
  const match=[...created.values()].find(entry=>entry.storeId===storeId && url.pathname==='/v1/orders/'+entry.remote.id);
  if (match) return Response.json(settled.get(match.remote.external_reference) || match.remote);
  throw new Error('Unexpected mocked Mercado Pago route');
};
const server=http.createServer(require('./index').api);
const db=admin.firestore();
let base,token,uid,customerId;
const post=async (route,body,auth=token,headers={})=>{
  const result=await originalFetch(base+route,{method:'POST',headers:{'Content-Type':'application/json',
    ...(auth?{Authorization:'Bearer '+auth}:{}),...headers},body:JSON.stringify(body)});
  return {status:result.status,data:await result.json()};
};
const select=async (storeId,mode='strong_auth',auth=token)=>{
  const {status,data}=await post('/checkout/identity',{storeId,mode},auth);
  assert.equal(status,200,JSON.stringify(data));
  return data.token;
};
const orderInput=(storeId,context)=>({
  lojaId:storeId,checkoutIdentityToken:context,idempotencyKey:randomUUID(),
  cliente:{id:customerId,nome:'Cliente Checkout teste',telefone:'62999995678',endereco:'Retirar na Loja'},
  itens:[{produtoId:'produto-teste-mp',quantity:1,preco:10}],pagamento:{mode:'ONLINE_NOW',forma:'Online'},
  subtotal:10,valorFrete:0,delivery:{pickup:true},
});
before(async ()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  base='http://127.0.0.1:'+server.address().port;
  const response=await originalFetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-api-key',
    {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:'mercadopago-'+Date.now()+'@example.test',
      password:'emulator-password-123',returnSecureToken:true})});
  const account=await response.json();uid=account.localId;token=account.idToken;
  assert.ok(token);
  customerId='mercadopago-http-'+uid;
  await db.doc('clientes/'+customerId).set({authOwnerUid:uid,nome:'Cliente Checkout teste',telefone:'62999995678'});
  await seedRegistry(db);
  await db.doc('customerAuthIdentities/'+digest('email_password',uid)).set({customerId,provider:'email_password',subject:uid,uid});
  for (const storeId of [matriz,garavelo]) {
    await Promise.all([db.doc('lojas/'+storeId).set({nome:storeId,ativo:true}),
      db.doc('lojas/'+storeId+'/configuracoes/config').set({manualOverride:{mode:'force_open'}}),
      db.doc('lojas/'+storeId+'/configuracoesInternas/onlinePayment').set({provider:'mercadopago'}),
      collectorRef(db,credentials[storeId].collectorId).set({storeId}),
      db.doc('lojas/'+storeId+'/produtos/produto-teste-mp').set({nome:'Produto sintético',ativo:true,status:'Ativo',preco:10,estoque:10}),
    ]);
  }
});
after(async ()=>{
  global.fetch=originalFetch;
  SecretManagerServiceClient.prototype.accessSecretVersion=originalAccess;
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  await admin.app().delete();
});

test('checkout público cria uma order por pedido e mantém conta e loja originais',async ()=>{
  for (const storeId of [matriz,garavelo]) {
    const config=await originalFetch(base+'/checkout/config?lojaId='+storeId);
    assert.deepEqual(await config.json(),{enabled:true,paymentProvider:'mercadopago'});
    const context=await select(storeId);
    const input=orderInput(storeId,context);
    const tampered=await post('/checkout/confirmar',{...input,subtotal:1,storeId});
    assert.equal(tampered.status,409,tampered.data.message);
    const first=await post('/checkout/confirmar',input);
    assert.equal(first.status,200,JSON.stringify(first.data));
    const id=first.data.paymentId;
    assert.equal(first.data.paymentProvider,'mercadopago');
    assert.equal(created.get(id).storeId,storeId);
    assert.equal(first.data.checkoutUrl,created.get(id).remote.checkout_url);
    const orderRef=db.doc('lojas/'+storeId+'/pedidos/'+id);
    assert.equal((await orderRef.get()).get('paymentProvider'),'mercadopago');
    assert.equal((await db.doc('lojas/'+storeId+'/produtos/produto-teste-mp').get()).get('estoque'),9);
    const repeat=await post('/checkout/confirmar',input);
    assert.equal(repeat.data.paymentId,id);
    const alternate=await select(storeId);
    const settings=db.doc('lojas/'+storeId+'/configuracoesInternas/onlinePayment');
    await settings.set({provider:'infinitepay'});
    try {
      const anotherTab=await post('/checkout/confirmar',orderInput(storeId,alternate));
      assert.equal(anotherTab.status,200,JSON.stringify(anotherTab.data));
      assert.equal(anotherTab.data.paymentId,id);
    } finally {
      await settings.set({provider:'mercadopago'});
    }

    const checked=await post('/checkout/payment-status',{paymentId:id,paymentReturnToken:first.data.paymentReturnToken,
      status:'approved',collection_status:'approved',payment_id:'101'},null);
    assert.equal(checked.status,200,JSON.stringify(checked.data));
    assert.equal(checked.data.payment_status,'PENDING');
    const fakeReceipt=await post('/checkout/payment-status',{paymentId:id,status:'approved'},null);
    assert.equal(fakeReceipt.status,404);
    settled.set(id,orderFixture({reference:id,settings:credentials[storeId],n:created.get(id).n,
      status:'processed',detail:'accredited',now:Date.now()+1000}));
    await db.doc('checkoutPayments/'+id).update({'mercadoPago.nextCheckAt':0});
    const approved=await post('/checkout/payment-status',{paymentId:id});
    assert.equal(approved.data.payment_status,'PAID');
    assert.equal((await orderRef.get()).get('order_status'),'CONFIRMED');
    const alreadyPaid=await post('/checkout/confirmar',input);
    assert.equal(alreadyPaid.data.payment_status,'PAID');
    assert.equal(alreadyPaid.data.checkoutUrl,null);
    const chargeId=settled.get(id).id;
    const webhook='/checkout/mercadopago/webhook/'+storeId+'?data.id='+chargeId+'&type=order';
    const payload={type:'order',data:{id:chargeId},application_id:credentials[storeId].applicationId,
      user_id:credentials[storeId].collectorId,live_mode:false};
    assert.equal((await post(webhook,payload,null)).status,401);
    const requestId='request-'+chargeId,ts=String(Date.now());
    const signature=createHmac('sha256',credentials[storeId].webhookSecret)
      .update('id:'+chargeId.toLowerCase()+';request-id:'+requestId+';ts:'+ts+';').digest('hex');
    const duplicate=await post(webhook,payload,null,{'x-request-id':requestId,'x-signature':'ts='+ts+',v1='+signature});
    assert.equal(duplicate.status,200,JSON.stringify(duplicate.data));
  }
  assert.equal(created.size,2);
});
test('visitante tem pagamento hospedado bloqueado e pode combinar pagamento',async ()=>{
  const count=netCalls.length;
  const guest=await select(matriz,'guest',null);
  const input=orderInput(matriz,guest);
  const blocked=await post('/checkout/confirmar',input,null);
  assert.equal(blocked.status,403);
  const offline=await post('/checkout/confirmar',{...input,pagamento:{mode:'AGREED_LATER',forma:'A combinar'}},null);
  assert.equal(offline.status,200,JSON.stringify(offline.data));
  assert.equal(netCalls.length,count);
});
