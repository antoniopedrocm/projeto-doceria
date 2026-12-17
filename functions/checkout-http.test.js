process.env.FIRESTORE_EMULATOR_HOST='127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST='127.0.0.1:9099';
process.env.GCLOUD_PROJECT='demo-doceria-checkout';
process.env.FUNCTIONS_EMULATOR='true';
process.env.FREIGHT_DISTANCE_PROVIDER='legacy';
process.env.GOOGLE_MAPS_SERVER_API_KEY='test-only-not-a-real-key';
const {test,after,before}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const admin=require('firebase-admin');
const {digest}=require('./checkout-auth');
const {seedRegistry}=require('./customer-registry.test-fixture');
const originalFetch=global.fetch;
let links=0;
let freightLookups=0;
let nextLinkError=null;
let nextCheckResult=null;
const checkBodies=[];
const linkBodies=[];
// Only this test process substitutes the external provider. Production has no mock endpoint.
global.fetch=async(url,options)=>{
  if(String(url).startsWith('https://maps.googleapis.com/maps/api/distancematrix/json?')) {
    freightLookups++;
    const params=new URL(url).searchParams;
    assert.equal(params.get('mode'),'driving');
    assert.equal(params.get('key'),'test-only-not-a-real-key');
    const meters=params.get('destinations')==='Rua de teste' ? 2000 : 6000;
    return {ok:true,json:async()=>({status:'OK',rows:[{elements:[{status:'OK',distance:{value:meters}}]}]})};
  }
  if(String(url)==='https://api.checkout.infinitepay.io/links') {
    links++;linkBodies.push(JSON.parse(options.body));
    if(nextLinkError) {const error=nextLinkError;nextLinkError=null;return new Response(JSON.stringify(error),{status:400,headers:{'Content-Type':'application/json'}});}
    return {ok:true,json:async()=>({url:'https://buy.infinitepay.io/test-only'})};
  }
  if(String(url)==='https://api.checkout.infinitepay.io/payment_check' && nextCheckResult) {
    checkBodies.push(JSON.parse(options.body));
    return {ok:true,json:async()=>nextCheckResult};
  }
  if(String(url).startsWith('https://api.checkout.infinitepay.io/')) throw new Error('Unexpected provider call in test');
  return originalFetch(url,options);
};
const functions=require('./index');
const express=require('express');
const app=express();
app.post('/adminOrderSave',express.json(),functions.adminOrderSave);
app.use(functions.api);
const server=http.createServer(app);
const store='http-test-store';let base,token,anonymousToken,customerId,db,identityToken;
before(async()=>{
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));base=`http://127.0.0.1:${server.address().port}`;
  db=admin.firestore();
  const r=await originalFetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-api-key',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({returnSecureToken:true})});
  anonymousToken=(await r.json()).idToken;assert.ok(anonymousToken,'anonymous emulator token');
  const email=`checkout-${Date.now()}@example.test`;
  const accountResponse=await originalFetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-api-key',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password:'test-password-123',returnSecureToken:true})});
  const account=await accountResponse.json();token=account.idToken;assert.ok(token,'email emulator token');
  customerId=`http-customer-${account.localId}`;
  await db.doc(`clientes/${customerId}`).set({authOwnerUid:account.localId,nome:'Cliente teste',telefone:'62999991234',cuponsUsados:[]});
  await seedRegistry(db);
  await db.doc(`customerAuthIdentities/${digest('email_password',account.localId)}`).set({customerId,provider:'email_password',subject:account.localId,uid:account.localId});
  await db.doc(`lojas/${store}`).set({nome:'Loja de teste'});
  await db.doc(`lojas/${store}/configuracoes/config`).set({manualOverride:{mode:'force_open'},frete:{lat:-16,lng:-49,valorPorKm:2}});
  await db.doc(`lojas/${store}/configuracoesInternas/infinitepay`).set({enabled:true,handle:'merchant-test',redirectUrl:'https://example.com/return',webhookUrl:'https://example.com/webhook'});
  await db.doc(`lojas/${store}/produtos/product`).set({nome:'Produto fictício',ativo:true,status:'Ativo',preco:10,estoque:10});
  const selection=await selectIdentity('strong_auth');
  assert.equal(selection.status,200,JSON.stringify(selection));identityToken=selection.data.token;
});
after(async()=>{global.fetch=originalFetch;server.closeAllConnections();await new Promise(r=>server.close(r));await admin.app().delete();});
const body=()=>({lojaId:store,checkoutIdentityToken:identityToken,cliente:{id:customerId,nome:'Cliente teste',telefone:'62999991234',endereco:'Retirar na Loja'},itens:[{produtoId:'product',quantity:1,preco:10}],pagamento:{forma:'Online'},subtotal:10,valorFrete:0,delivery:{pickup:true},idempotencyKey:'http-test-'+Date.now()});
let identityCalls=0;
test('financial reconciliation requires active financial Staff, exact store scope and rejects Customer/anonymous/preview',async()=>{
  const url=base+'/staff/payment-reconciliation/list';
  const invoke=async(bearer=token,extra={},headers={})=>{
    const response=await originalFetch(url,{method:'POST',headers:{'Content-Type':'application/json',...(bearer?{Authorization:'Bearer '+bearer}:{}),...headers},body:JSON.stringify({storeId:store,...extra})});
    return {status:response.status,data:await response.json()};
  };
  assert.equal((await invoke(null)).status,401);
  const uid=customerId.slice('http-customer-'.length),profile=db.doc('users/'+uid);
  assert.equal((await invoke()).status,403);
  await profile.set({role:'gerente',ativo:true,lojaIds:[store],permissions:{financeiro:false}});
  assert.equal((await invoke()).status,403);
  await profile.set({role:'gerente',ativo:true,lojaIds:['foreign-store'],permissions:{financeiro:true}});
  assert.equal((await invoke()).status,403);
  await profile.set({role:'gerente',ativo:true,lojaIds:[store],permissions:{financeiro:true}});
  assert.equal((await invoke()).status,200);assert.equal((await invoke(token,{storeId:'foreign-store'})).status,403);
  assert.equal((await invoke(token,{}, {'X-Customer-Preview':'fixture'})).status,403);
  await profile.update({ativo:false});assert.equal((await invoke()).status,403);await profile.delete();
});
test('credencial do projeto SMS separado não autentica API privada nem inicia pagamento',async()=>{
  const parts=token.split('.');
  const claims=JSON.parse(Buffer.from(parts[1],'base64url').toString());
  claims.aud='demo-address-sms';claims.iss='https://securetoken.google.com/demo-address-sms';
  const foreign=[parts[0],Buffer.from(JSON.stringify(claims)).toString('base64url'),parts[2]].join('.');
  const priorLinks=links;assert.equal((await send(body(),foreign)).status,401);assert.equal(links,priorLinks);
  assert.notEqual((await selectIdentity('strong_auth',null,foreign)).status,200);
});
const selectIdentity=async(mode,context=null,bearer=token,storeId=store)=>{
  const r=await originalFetch(base+'/checkout/identity',{method:'POST',headers:{'Content-Type':'application/json',...(bearer?{Authorization:'Bearer '+bearer}:{}),'X-Forwarded-For':'fixture-'+(++identityCalls)},
    body:JSON.stringify({storeId,mode,checkoutIdentityToken:context})});
  return {status:r.status,data:await r.json()};
};
const send=async (b,bearer=token)=>{const value={...b};if(b.pagamento.forma!=='Online' && !b.pagamento.mode) delete value.checkoutIdentityToken;const r=await originalFetch(base+'/checkout/confirmar',{method:'POST',headers:{'Content-Type':'application/json',...(bearer?{Authorization:'Bearer '+bearer}:{})},body:JSON.stringify(value)});return {status:r.status,data:await r.json()};};

test('SMS grant continua separado de Auth; pagamento PHONE usa contexto próprio sem herdar ownership',async()=>{
  const {createCheckoutIdentity}=require('./checkout-identity'),{createAddressVerification}=require('./address-verification');
  const identities=createCheckoutIdentity({db});
  const found=await functions.lookupClientByPhone.run({data:{lojaId:store,telefone:'62999991234'},rawRequest:{ip:'verified-no-payment-fixture',headers:{}}});
  const input={storeId:store,checkoutIdentityToken:found.checkoutIdentity.token,checkoutIdentityRevision:found.checkoutIdentity.revision};
  const service=createAddressVerification({db,identities,provider:{load:async()=>({channels:{sms:{}},policy:{otpMs:300000,sessionMs:600000,resendMs:60000,maxAttempts:5,phoneHourly:5,ipHourly:10,globalDaily:100}}),start:async()=>({fixture:true}),verify:async()=>true}});
  const challenge=await service.start({...input,channel:'sms'},'verified-no-payment-fixture');
  const grant=await service.verify({...input,challengeId:challenge.challengeId,code:'123456'});
  assert.ok(grant.addressSessionToken);assert.equal((await identities.read(input.checkoutIdentityToken,store)).mode,'legacy_phone');
  const beforeLinks=links;
  await db.doc(`lojas/${store}/produtos/phone-grant`).set({nome:'Fixture telefone',preco:10,estoque:2,ativo:true});
  const result=await send({...body(),...input,itens:[{produtoId:'phone-grant',quantity:1,preco:10}],addressSessionToken:grant.addressSessionToken});
  assert.equal(result.status,200,JSON.stringify(result));assert.equal(links,beforeLinks+1);
  const payment=(await db.doc('checkoutPayments/'+result.data.paymentId).get()).data();
  assert.equal(payment.ownerUid,null);assert.equal(payment.checkoutIdentity.mode,'legacy_phone');
  assert.ok(result.data.paymentReturnToken);
});

test('rotas legadas não contornam OTP nem expõem endereço por telefone/Customer ID',async()=>{
  const target=db.doc('clientes/otp-http-private');
  const original={nome:'Privado',telefone:'62985007777',enderecos:[{nickname:'Casa',enderecoCompleto:'Endereço privado'}]};
  await target.set(original);
  const currentUid=customerId.slice('http-customer-'.length);
  for(const bearer of [null,token]) {
    const headers={'Content-Type':'application/json',...(bearer?{Authorization:'Bearer '+bearer}:{})};
    const get=await originalFetch(base+`/clientes/buscar?lojaId=${store}&telefone=${original.telefone}`,{headers});assert.ok(get.status>=400);
    const put=await originalFetch(base+`/clientes/${target.id}?lojaId=${store}`,{method:'PUT',headers,body:JSON.stringify({enderecos:[]})});assert.ok(put.status>=400);
    const post=await originalFetch(base+`/clientes?lojaId=${store}`,{method:'POST',headers,body:JSON.stringify({...original,enderecos:[]})});assert.ok(post.status>=400);
    await assert.rejects(()=>functions.addClientAddress.run({auth:bearer?{uid:currentUid,token:{}}:null,data:{lojaId:store,clientId:target.id,address:{nickname:'Tentativa',enderecoCompleto:'Novo',lat:-16,lng:-49}}}),e=>e.code==='permission-denied');
  }
  assert.deepEqual((await target.get()).data(),original);
  const lookup=await functions.lookupClientByPhone.run({data:{lojaId:store,telefone:'62985007778'},rawRequest:{ip:'otp-new-client-fixture',headers:{}}});
  const create=await originalFetch(base+`/clientes?lojaId=${store}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({nome:'Novo',telefone:'62985007778',enderecos:[],checkoutIdentityToken:lookup.checkoutIdentity.token,checkoutIdentityRevision:lookup.checkoutIdentity.revision})});
  assert.equal(create.status,201);const result=await create.json();assert.deepEqual(Object.keys(result),['id']);
  const bound=await functions.lookupClientByPhone.run({data:{lojaId:store,telefone:'62985007778',checkoutIdentityToken:lookup.checkoutIdentity.token,checkoutIdentityRevision:lookup.checkoutIdentity.revision},rawRequest:{ip:'otp-new-client-fixture',headers:{}}});
  assert.equal(bound.found,true);assert.equal(bound.client.enderecos.length,0);
  const context=await require('./checkout-identity').createCheckoutIdentity({db}).read(bound.checkoutIdentity.token,store);assert.equal(context.legacyCustomerId,result.id);
});
test('visitante e sessão anônima não iniciam pagamento online',async()=>{
  const b=body();
  assert.equal((await send(b,anonymousToken)).status,403);
  assert.equal((await send({...b,cliente:{...b.cliente,id:'demo-celular'}})).status,403);
});

test('seleção weak bloqueia token Firebase válido, modo forjado e omissão de contexto antes de cobrança/estoque',async()=>{
  const priorLinks=links;
  const stock=(await db.doc(`lojas/${store}/produtos/product`).get()).data().estoque;
  for(const mode of ['legacy_phone','guest']) {
    const selected=await selectIdentity(mode);assert.equal(selected.status,200);
    for(const extra of [{},{identityMode:'strong_auth'},{checkoutIdentityToken:null}]) {
      const denied=await send({...body(),checkoutIdentityToken:selected.data.token,...extra});
      assert.equal(denied.status,403,JSON.stringify(denied));
    }
  }
  assert.equal(links,priorLinks);
  assert.equal((await db.doc(`lojas/${store}/produtos/product`).get()).data().estoque,stock);
});

test('promoção explícita valida Customer; demover novamente revoga checkout, sem merge',async()=>{
  const selected=await selectIdentity('legacy_phone');
  const promoted=await selectIdentity('strong_auth',selected.data.token);
  assert.equal(promoted.status,200);
  const {createCheckoutIdentity}=require('./checkout-identity');
  const identities=createCheckoutIdentity({db});
  const saved=await identities.read(selected.data.token,store);
  assert.equal(saved.mode,'strong_auth');assert.equal(saved.customerId,customerId);
  assert.throws(()=>identities.requireStrong(saved,'other-uid',customerId));
  await assert.rejects(()=>identities.read(selected.data.token,'loja-futura-teste'));
  const demoted=await selectIdentity('legacy_phone',selected.data.token);
  assert.equal(demoted.status,200);
  const denied=await send({...body(),checkoutIdentityToken:selected.data.token});
  assert.equal(denied.status,403);
  assert.equal((await db.doc(`clientes/${customerId}`).get()).data().authOwnerUid,saved.ownerUid);
  assert.notEqual((await selectIdentity('strong_auth',null,anonymousToken)).status,200);
});

test('serviço de iniciação rejeita marcador weak e contexto strong posteriormente demovido',async()=>{
  const {createPaymentService}=require('./checkout-payment');
  const {createCheckoutIdentity}=require('./checkout-identity');
  const selected=await selectIdentity('strong_auth');
  const identities=createCheckoutIdentity({db});
  const context=await identities.read(selected.data.token,store);
  const service=createPaymentService({db,admin,provider:{create:()=>{throw new Error('PROVIDER MUST NOT BE CALLED');}}});
  const ref=db.doc('checkoutPayments/identity-guard-fixture');
  const basePayment={storeId:store,ownerUid:context.ownerUid,payment_status:'PENDING',reservation:{state:'NONE'}};
  await ref.set({...basePayment,checkoutIdentity:{mode:'legacy_phone'}});
  await assert.rejects(()=>service.start(ref.id,context.ownerUid),e=>e.httpStatus===403);
  await ref.set({...basePayment,checkoutIdentity:{mode:'strong_auth',contextPath:identities.ref(selected.data.token).path,revision:context.revision,customerId}});
  await selectIdentity('guest',selected.data.token);
  await assert.rejects(()=>service.start(ref.id,context.ownerUid),e=>e.httpStatus===403);
  await ref.delete();
});

test('pedido weak compra sem autenticação e não herda ownership nem altera Customer',async()=>{
  const customer=db.doc(`clientes/${customerId}`),before=(await customer.get()).data(),priorLinks=links;
  await db.doc(`lojas/${store}/produtos/weak-offline`).set({nome:'Fixture offline',preco:10,estoque:2,ativo:true});
  const lookup=await functions.lookupClientByPhone.run({data:{lojaId:store,telefone:before.telefone},rawRequest:{headers:{},ip:'weak-offline-fixture'}});
  const b={...body(),checkoutIdentityToken:lookup.checkoutIdentity.token,pagamento:{forma:'Dinheiro'},itens:[{produtoId:'weak-offline',quantity:1,preco:10}]};
  const r=await originalFetch(base+'/checkout/confirmar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});
  const data=await r.json();assert.equal(r.status,200,JSON.stringify(data));
  const order=(await db.doc(`lojas/${store}/pedidos/${data.id}`).get()).data();
  assert.equal(order.checkoutIdentity.mode,'legacy_phone');assert.equal(order.checkoutIdentity.legacyClientId,customerId);
  assert.equal(order.clienteId,customerId);assert.equal(order.ownerUid,undefined);assert.equal(order.paymentId,undefined);
  assert.deepEqual((await customer.get()).data(),before);assert.equal(links,priorLinks);
});
test('HTTP online reserva uma vez e devolve o mesmo checkout no retry',async()=>{
  const priorLinks=links,b=body();const a=await send(b);assert.equal(a.status,200,JSON.stringify(a.data));
  const retry=await send(b);assert.equal(retry.status,200);assert.equal(retry.data.id,a.data.id);assert.equal(links,priorLinks+1);
  const order=(await db.doc(`lojas/${store}/pedidos/${a.data.id}`).get()).data();
  assert.equal(order.payment_status,'PENDING');assert.equal(order.order_status,'PENDING');assert.equal(order.status,'Aguardando pagamento');
  assert.equal((await db.doc(`lojas/${store}/produtos/product`).get()).data().estoque,9);
  const conflict=await send({...b,cliente:{...b.cliente,nome:'Outro'}});assert.equal(conflict.status,409);
});

test('HTTP mantém item 12 + frete 4 no pedido e no valor enviado à InfinitePay',async()=>{
  await db.doc(`lojas/${store}/produtos/freight-test`).set({nome:'Doce teste',ativo:true,status:'Ativo',preco:12,estoque:2});
  const b=body();
  Object.assign(b,{itens:[{produtoId:'freight-test',quantity:1,preco:12}],subtotal:12,valorFrete:4,distanciaFreteKm:2,
    whatsappConsent:{accepted:true,version:'order-confirmation-v1'},delivery:{pickup:false,lat:-16,lng:-49}});
  b.cliente.endereco='Rua de teste';
  const result=await send(b);
  assert.equal(result.status,200,JSON.stringify(result));
  const order=(await db.doc(`lojas/${store}/pedidos/${result.data.id}`).get()).data();
  const payment=(await db.doc(`checkoutPayments/${result.data.paymentId}`).get()).data();
  assert.equal(order.valorFrete,4);
  assert.equal(order.total,16);
  assert.equal(payment.amount,1600);
  assert.equal(linkBodies.at(-1).items[0].price,1600);
  assert.equal(linkBodies.at(-1).handle,'merchant-test');
  assert.equal(order.whatsappConfirmation.consent.granted,true);
  assert.equal(result.data.whatsappPhoneStatus,'valid');
  const retry=await send(b);
  assert.equal(retry.data.id,result.data.id);
});
test('falha temporária na consulta do provedor retorna 5xx ao webhook para permitir retry',async()=>{
  const b=body();const created=await send(b);
  assert.equal(created.status,200);
  const response=await originalFetch(base+'/checkout/webhook',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({order_nsu:created.data.paymentId,transaction_nsu:'unavailable',invoice_slug:'unavailable'})});
  assert.equal(response.status,500);
  assert.equal((await db.doc(`checkoutPayments/${created.data.paymentId}`).get()).data().payment_status,'PENDING');
});

test('HTTP webhook e payment-status confirmam uma vez nas duas ordens e ignoram evento não pago antigo',async()=>{
  const eventBase=base,eventToken=token;
  try {
    for(const first of ['webhook','payment-status']) {
      const b=body(),productId='events-'+first;
      b.idempotencyKey='financial-events-'+first;
      b.itens=[{produtoId:productId,quantity:1,preco:10}];
      const product=db.doc(`lojas/${store}/produtos/${productId}`);
      await product.set({nome:'Produto de eventos',ativo:true,status:'Ativo',preco:10,estoque:3});
      const created=await send(b);
      assert.equal(created.status,200);
      const paymentId=created.data.paymentId;
      const reference={paymentId,order_nsu:paymentId,transaction_nsu:'events-'+first,slug:'invoice-'+first,
        handle:'untrusted-merchant',amount:1};
      const event=async(type)=>{
        const response=await originalFetch(eventBase+'/checkout/'+type,{method:'POST',
          headers:{'Content-Type':'application/json',...(type==='payment-status'?{Authorization:'Bearer '+eventToken}:{})},
          body:JSON.stringify(reference)});
        assert.equal(response.status,200);
        return response.json();
      };
      nextCheckResult={success:true,paid:true,amount:1000,paid_amount:1000,capture_method:'pix'};
      await event(first);
      await event(first==='webhook'?'payment-status':'webhook');
      await event(first);
      const payment=await db.doc('checkoutPayments/'+paymentId).get();
      assert.equal(payment.data().payment_status,'PAID');
      assert.equal(payment.data().reservation.state,'CONSUMED');
      assert.equal((await db.doc(payment.data().orderPath).get()).data().order_status,'CONFIRMED');
      assert.equal((await product.get()).data().estoque,2);
      assert.equal((await db.collection('checkoutReceipts').where('paymentId','==',paymentId).get()).size,1);
      const inputs=checkBodies.filter(input=>input.order_nsu===paymentId);
      assert.equal(inputs.length,1); // Duplicate delivery uses the immutable verified receipt.
      for(const input of inputs) assert.deepEqual(input,{handle:'merchant-test',order_nsu:paymentId,
        transaction_nsu:reference.transaction_nsu,slug:reference.slug});
      nextCheckResult={success:true,paid:false};
      assert.equal((await event('payment-status')).payment_status,'PAID');
      assert.equal((await product.get()).data().estoque,2);
    }
  } finally {nextCheckResult=null;}
});
test('HTTP holds unverified event hints before financial work for both pending and paid orders',async()=>{
  try {
    const b=body();
    b.idempotencyKey='held-events-'+require('node:crypto').randomUUID();
    const product=db.doc(`lojas/${store}/produtos/held-event-product`);
    await product.set({nome:'Produto auditoria',ativo:true,status:'Ativo',preco:10,estoque:3});
    b.itens=[{produtoId:'held-event-product',quantity:1,preco:10}];
    const created=await send(b);assert.equal(created.status,200);
    const ref=db.doc('checkoutPayments/'+created.data.paymentId);
    const reference={order_nsu:ref.id,transaction_nsu:'held-event-transaction',slug:'held-event-invoice'};
    const webhook=async value=>{
      const r=await originalFetch(base+'/checkout/webhook',{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify(value)});
      return {status:r.status,body:await r.json()};
    };
    nextCheckResult={success:true,paid:true,amount:1000,paid_amount:1000,capture_method:'pix'};
    for(const state of ['PENDING','PAID']) {
      if(state==='PAID')assert.equal((await webhook(reference)).status,200);
      const payment=(await ref.get()).data(),orderRef=db.doc(payment.orderPath);
      const order=(await orderRef.get()).data(),queries=checkBodies.length;
      for(const event of ['created','refunded','refunded','canceled','payment_failed','settled','unknown']) {
        assert.deepEqual(await webhook({...reference,event,paid:true}),
          {status:200,body:{ok:true,eventDisposition:'UNVERIFIED'}});
      }
      for(const status of ['PENDING','FAILED','CANCELED']) {
        assert.equal((await webhook({...reference,status})).body.eventDisposition,'UNVERIFIED');
      }
      assert.equal(checkBodies.length,queries);
      assert.deepEqual((await ref.get()).data(),payment);
      assert.deepEqual((await orderRef.get()).data(),order);
      assert.equal((await product.get()).data().estoque,2);
      assert.equal((await db.collection('checkoutReceipts').where('paymentId','==',ref.id).get()).size,state==='PAID'?1:0);
    }
    assert.equal((await webhook([])).status,400);
  } finally {nextCheckResult=null;}
});

test('HTTP oculta erro upstream e mantém tentativa ambígua sem novo link ou reserva duplicada',async()=>{
  const b=body();
  const callsBefore=links;
  const stockRef=db.doc(`lojas/${store}/produtos/diagnostic-test`);
  await stockRef.set({nome:'Produto diagnóstico',ativo:true,status:'Ativo',preco:10,estoque:2});
  b.itens=[{produtoId:'diagnostic-test',quantity:1,preco:10}];
  const stockBefore=(await stockRef.get()).data().estoque;
  nextLinkError={error:{code:'invalid_customer',message:'private-fixture@example.test secret-fixture-token'}};
  const result=await send(b);
  assert.equal(result.status,502);
  assert.deepEqual(result.data,{ok:false,message:'A InfinitePay não respondeu. Consulte o pedido antes de tentar novamente.'});
  const uid=(await admin.auth().verifyIdToken(token)).uid;
  const pending=await db.collection('checkoutPayments').where('ownerUid','==',uid).get();
  const matches=pending.docs.filter(doc=>doc.data().linkState==='RECONCILIATION_REQUIRED');
  assert.equal(matches.length,1);
  assert.equal(matches[0].data().payment_status,'PENDING');
  const order=(await db.doc(matches[0].data().orderPath).get()).data();
  assert.equal(order.order_status,'PENDING');
  assert.equal(order.payment_status,'PENDING');
  assert.equal((await stockRef.get()).data().estoque,stockBefore-1);
  const retry=await send(b);
  assert.equal(retry.status,409);
  assert.equal(links,callsBefore+1);
  assert.equal((await stockRef.get()).data().estoque,stockBefore-1);
});
test('prefill recorrente usa Customer canônico via alias, ignora telefone/nome/PCI do browser e mantém o mesmo E.164',async()=>{
  const {createHash}=require('node:crypto');
  const identity=await admin.auth().verifyIdToken(token),aliasId='prefill-reviewed-alias';
  const mapping=db.doc(`customerAuthIdentities/${digest('email_password',identity.uid)}`),prior=(await mapping.get()).data();
  const alias=db.doc(`clientes/${aliasId}`),aliasMap=db.doc('integrations/customerRegistry/aliases/'+createHash('sha256').update(aliasId).digest('hex'));
  await alias.set({canonicalStatus:'ALIAS',canonicalCustomerId:customerId,nome:'Nome antigo do alias',telefone:'62985007778'});
  await aliasMap.set({state:'READY',customerId});await mapping.update({customerId:aliasId});
  await db.doc(`lojas/${store}/produtos/canonical-prefill`).set({nome:'Produto prefill',ativo:true,status:'Ativo',preco:10,estoque:3});
  const seen=[];
  try {
    const selected=await selectIdentity('strong_auth');assert.equal(selected.status,200);
    for(const phone of ['62985007778','+5562985007778']) {
      const b=body();b.checkoutIdentityToken=selected.data.token;b.idempotencyKey=require('node:crypto').randomUUID();
      b.itens=[{produtoId:'canonical-prefill',quantity:1,preco:10}];
      Object.assign(b.cliente,{nome:'Nome enviado pelo navegador',telefone:phone,email:'browser@example.test',cardNumber:'PCI_SENTINEL',CVV:'CVV_SENTINEL',cardToken:'TOKEN_SENTINEL'});
      const result=await send(b);assert.equal(result.status,200,JSON.stringify(result));
      const payload=linkBodies.at(-1),payment=(await db.doc(`checkoutPayments/${result.data.paymentId}`).get()).data();
      const order=(await db.doc(payment.orderPath).get()).data();
      assert.equal(payment.checkoutIdentity.customerId,customerId);assert.equal(order.clienteId,customerId);
      assert.deepEqual(payload.customer,{name:'Cliente teste',phone_number:'+5562999991234',email:identity.email});
      assert.deepEqual(payment.customer,payload.customer);assert.deepEqual(Object.keys(payload.customer).sort(),['email','name','phone_number']);
      assert.doesNotMatch(JSON.stringify({payload,payment,order}),/PCI_SENTINEL|CVV_SENTINEL|TOKEN_SENTINEL/);
      seen.push(payload.customer.phone_number);
    }
    assert.deepEqual(seen,['+5562999991234','+5562999991234']);
  } finally {await mapping.set(prior);await alias.delete();await aliasMap.delete();}
});
test('HTTP rejeita quantidade duplicada/preço/frete manipulados',async()=>{
  const b=body();
  assert.equal((await send({...b,itens:[...b.itens,...b.itens],subtotal:20})).status,400);
  assert.equal((await send({...b,itens:[{...b.itens[0],preco:1}],subtotal:1})).status,409);
  assert.equal((await send({...b,cliente:{...b.cliente,endereco:'Entrega'},delivery:{lat:-17,lng:-49}})).status,409);
});
test('HTTP valida frete e distância contra endereço server-side e snapshot no retry',async()=>{
  const b=body();
  Object.assign(b,{cliente:{...b.cliente,endereco:'Rua de teste'},valorFrete:4,distanciaFreteKm:2,
    delivery:{pickup:false,lat:-80,lng:100}});
  // Caller coordinates cannot replace the persisted delivery address in pricing.
  const accepted=await send(b);assert.equal(accepted.status,200,JSON.stringify(accepted));
  const attempts=[{valorFrete:1},{valorFrete:0},{valorFrete:4,frete:0},
    {valorFrete:false},{distanciaFreteKm:0},{cliente:{...b.cliente,endereco:'Outro endereço'}},
    {cliente:{...b.cliente,endereco:'Retirar na Loja'},delivery:{pickup:false}}];
  for(const changes of attempts) {
    const response=await send({...b,...changes,idempotencyKey:require('node:crypto').randomUUID()});
    assert.equal(response.status,409,JSON.stringify({changes,response}));
  }
  assert.equal((await send({...b,valorFrete:0})).status,409);
  assert.equal((await send(b)).data.id,accepted.data.id);
  const guestContext=await selectIdentity('guest',null,null);
  assert.equal(guestContext.status,200);
  const legacyInput={itens:b.itens,clienteNome:b.cliente.nome,telefone:b.cliente.telefone,
    checkoutIdentityToken:guestContext.data.token,idempotencyKey:require('node:crypto').randomUUID(),
    clienteEndereco:'Rua de teste',distanciaFreteKm:2};
  const legacy=await originalFetch(base+`/pedidos?lojaId=${store}`,{method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({...legacyInput,frete:0})});
  assert.equal(legacy.status,409);
  const alias=await originalFetch(base+`/pedidos?lojaId=${store}`,{method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({...legacyInput,clienteEndereco:'Outro endereço',cliente:{endereco:'Rua de teste'},frete:4})});
  assert.equal(alias.status,409);
  const delivery=await originalFetch(base+`/pedidos?lojaId=${store}`,{method:'POST',
    headers:{'Content-Type':'application/json'},
    body:JSON.stringify({...legacyInput,frete:4})});
  assert.equal(delivery.status,201);
  const {id}=await delivery.json();
  const order=(await db.doc(`lojas/${store}/pedidos/${id}`).get()).data();
  assert.equal(order.valorFrete,4);
  assert.equal(order.total,14);
  assert.equal(order.paymentMode,'AGREED_LATER');
  const offline=await send({...b,checkoutIdentityToken:guestContext.data.token,
    cliente:{...b.cliente,id:null},pagamento:{mode:'AGREED_LATER',forma:'A combinar'},
    idempotencyKey:require('node:crypto').randomUUID()},anonymousToken);
  assert.equal(offline.status,200,JSON.stringify(offline));
  assert.equal(offline.data.total,14);
  const configRef=db.doc(`lojas/${store}/configuracoes/config`);
  const original=(await configRef.get()).data();
  try {
    await configRef.set({...original,frete:{...original.frete,valorPorKm:0,valorMinimoFrete:0}});
    const zero=await send({...b,valorFrete:0,idempotencyKey:require('node:crypto').randomUUID()});
    assert.equal(zero.status,200,JSON.stringify(zero));
    assert.equal((await db.doc(`lojas/${store}/pedidos/${zero.data.id}`).get()).data().valorFrete,0);
  } finally {await configRef.set(original);}
});
test('visitante offline preserva criação sem gateway e status não é controlado pelo navegador',async()=>{
  const previousLinks=links;
  const {input}=await guestFixture();
  const b={...input,status:'Entregue'};
  const r=await send(b,anonymousToken);assert.equal(r.status,200,JSON.stringify(r.data));
  assert.equal((await db.doc(`lojas/${store}/pedidos/${r.data.id}`).get()).data().status,'Pendente');assert.equal(links,previousLinks);
});
test('HTTP reserva limite de cupom entre compras concorrentes e libera após expiração',async()=>{
  const {createPaymentService}=require('./checkout-payment');
  const coupon=db.doc(`lojas/${store}/configuracoes/config/cupons/reservation`);
  const customer=db.doc(`clientes/${customerId}`);
  await coupon.set({codigo:'RESERVA',status:'Ativo',limiteUso:1,usos:0,tipoDesconto:'fixo',valor:1});
  await customer.set({cuponsUsados:[],cuponsReservados:[]},{merge:true});
  const b={...body(),cupom:{codigo:'RESERVA'},cliente:{...body().cliente,id:customer.id}};
  const other={...b,idempotencyKey:b.idempotencyKey+'-other'};
  const attempts=await Promise.all([send(b),send(other)]);
  assert.equal(attempts.filter(r=>r.status===200).length,1,JSON.stringify(attempts));
  const accepted=attempts.find(r=>r.status===200).data;
  assert.equal((await coupon.get()).data().usos,0);
  assert.equal((await coupon.get()).data().reservados,1);
  assert.deepEqual((await customer.get()).data().cuponsUsados,[]);
  assert.deepEqual((await customer.get()).data().cuponsReservados,['RESERVA']);
  assert.notEqual((await send({...other,pagamento:{forma:'Dinheiro'}})).status,200);
  const payment=db.doc(`checkoutPayments/${accepted.paymentId}`);
  await payment.update({expiresAt:admin.firestore.Timestamp.fromMillis(1)});
  await createPaymentService({db,admin}).expire(accepted.paymentId);
  assert.equal((await coupon.get()).data().reservados,0);
  assert.deepEqual((await customer.get()).data().cuponsReservados,[]);
  const retry=await send({...b,idempotencyKey:b.idempotencyKey+'-new'});
  assert.equal(retry.status,200,JSON.stringify(retry));
});

test('escolhas autenticadas: combinar é pendente, sem método/gateway, estoque/cupom uma vez em duplo envio',async()=>{
  const selected=await selectIdentity('strong_auth');assert.equal(selected.status,200);
  const product=db.doc(`lojas/${store}/produtos/choice-fixture`),coupon=db.doc(`lojas/${store}/configuracoes/config/cupons/choice-fixture`);
  await product.set({nome:'Produto escolha fictício',ativo:true,status:'Ativo',preco:10,estoque:5});
  await coupon.set({codigo:'CHOICE',status:'Ativo',limiteUso:5,usos:0,tipoDesconto:'fixo',valor:1});
  const previousLinks=links;
  const b={...body(),checkoutIdentityToken:selected.data.token,idempotencyKey:require('node:crypto').randomUUID(),
    itens:[{produtoId:product.id,quantity:1,preco:10}],pagamento:{mode:'AGREED_LATER',forma:'A combinar',paymentMethod:'PIX',payment_status:'PAID'},cupom:{codigo:'CHOICE'},whatsappConsent:{accepted:false,version:'order-confirmation-v1'}};
  const results=await Promise.all([send(b),send(b)]);
  results.forEach(result=>assert.equal(result.status,200,JSON.stringify(result)));
  assert.equal(results[0].data.id,results[1].data.id);
  const ref=db.doc(`lojas/${store}/pedidos/${results[0].data.id}`),order=(await ref.get()).data();
  assert.equal(order.paymentMode,'AGREED_LATER');assert.equal(order.paymentMethod,null);assert.equal(order.paymentStatus,'PENDING');assert.equal(order.payment_status,undefined);assert.equal(order.status,'Pendente');assert.equal(order.paymentId,undefined);
  assert.equal(order.formaPagamento,'A combinar');assert.equal(order.total,9);assert.equal(order.clienteId,customerId);
  const {assertCustomerRelationship,relationshipRef}=require('./customer-store-relationship');
  await assertCustomerRelationship({db,storeId:store,customerId});
  assert.equal((await relationshipRef(db,store,customerId).get()).get('source'),'STRONG_CHECKOUT');
  assert.equal((await product.get()).get('estoque'),4);assert.equal((await coupon.get()).get('usos'),1);
  assert.equal((await db.doc('checkoutPayments/'+ref.id).get()).exists,false);
  assert.equal(links,previousLinks);assert.equal((await send(b)).data.id,ref.id);
  const changed=await send({...b,pagamento:{mode:'ONLINE_NOW',forma:'Online'}});assert.equal(changed.status,409);assert.equal(links,previousLinks);
  for(const mode of ['guest','legacy_phone']) {
    const weak=await selectIdentity(mode);
    const denied=await send({...b,checkoutIdentityToken:weak.data.token,idempotencyKey:require('node:crypto').randomUUID()});
    assert.equal(denied.status,403,JSON.stringify(denied));
  }
});
test('ONLINE_NOW mantém checkout online; método só vem da confirmação do provedor',async()=>{
  const selected=await selectIdentity('strong_auth');
  const b={...body(),checkoutIdentityToken:selected.data.token,idempotencyKey:require('node:crypto').randomUUID(),pagamento:{mode:'ONLINE_NOW',forma:'Online'}};
  await db.doc(`lojas/${store}/produtos/product`).update({estoque:10});
  const previous=links,result=await send(b);assert.equal(result.status,200,JSON.stringify(result));assert.equal(links,previous+1);
  const order=(await db.doc(`lojas/${store}/pedidos/${result.data.id}`).get()).data();
  assert.equal(order.paymentMode,'ONLINE_NOW');assert.equal(order.paymentMethod,null);assert.equal(order.payment_status,'PENDING');
  assert.equal((await send(b)).data.id,result.data.id);assert.equal(links,previous+1);
});
test('HTTP refund registration enforces FULL after Staff/store authorization; unsigned events stay pending otherwise',async()=>{
 const id=require('node:crypto').createHash('sha256').update('http-refund-scope-fixture').digest('hex'),uid=customerId.slice('http-customer-'.length);
 const profile=db.doc('users/'+uid),payment=db.doc('checkoutPayments/'+id),order=db.doc('lojas/'+store+'/pedidos/'+id);
 const refs={order_nsu:id,transaction_nsu:'http-refund-transaction',invoice_slug:'http-refund-slug'};
 await order.set({lojaId:store,paymentId:id,total:10,payment_status:'PAID',order_status:'CONFIRMED'});
 await payment.set({storeId:store,orderId:id,orderPath:order.path,ownerUid:uid,handle:'merchant-test',amount:1000,payment_status:'PAID',transactionNsu:refs.transaction_nsu,slug:refs.invoice_slug});
 const input={storeId:store,paymentId:id,type:'REFUND_EXPECTED',transactionNsu:refs.transaction_nsu,slug:refs.invoice_slug,executionConfirmed:true,executionReference:'emulated-external-refund',requestId:'http-refund-scope-request'};
 const register=async(value,bearer=token)=>{const r=await originalFetch(base+'/staff/payment-reconciliation/register',{method:'POST',headers:{'Content-Type':'application/json',...(bearer?{Authorization:'Bearer '+bearer}:{})},body:JSON.stringify(value)});return {status:r.status,data:await r.json()};};
 const event=async event_type=>{const r=await originalFetch(base+'/checkout/webhook',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...refs,event_type})});return {status:r.status,data:await r.json()};};
 try {
  assert.equal((await register({...input,refundScope:'FULL'},null)).status,401);assert.equal((await register({...input,refundScope:'FULL'})).status,403);
  await profile.set({role:'gerente',ativo:true,lojaIds:[store],permissions:{financeiro:true}});
  assert.equal((await register({...input,storeId:'foreign-store',refundScope:'FULL'})).status,403);
  for(const refundScope of [undefined,'PARTIAL','UNKNOWN'])assert.equal((await register({...input,refundScope})).status,400);
  assert.equal((await register({...input,refundScope:'FULL',executionConfirmed:false})).status,400);
  const held=await event('refunded');assert.equal(held.status,200);assert.equal(held.data.eventDisposition,'PENDING_RECONCILIATION');assert.equal((await payment.get()).data().payment_status,'PAID');
  const registered=await register({...input,refundScope:'FULL'});assert.equal(registered.status,200,JSON.stringify(registered.data));
  assert.equal((await register({...input,refundScope:'FULL'})).data.duplicate,true);
  const matched=await event('refunded');assert.equal(matched.status,200);assert.equal(matched.data.payment_status,'REFUNDED');
  assert.equal((await event('expired')).data.eventDisposition,'INFORMATIONAL_UNVERIFIED');assert.equal((await payment.get()).data().payment_status,'REFUNDED');
  const ledger=await db.collection('integrations/paymentReconciliation/ledger').where('paymentId','==',id).get();assert.equal(ledger.size,1);assert.equal(ledger.docs[0].data().refundScope,'FULL');
 } finally {await profile.delete();}
});

async function guestFixture(mode='AGREED_LATER') {
  const selected=await selectIdentity('guest',null,null);assert.equal(selected.status,200);
  const product=db.doc(`lojas/${store}/produtos/guest-${require('node:crypto').randomUUID()}`);
  await product.set({nome:'Produto visitante sintético',preco:10,estoque:8,ativo:true,status:'Ativo'});
  const input={...body(),checkoutIdentityToken:selected.data.token,idempotencyKey:require('node:crypto').randomUUID(),
    cliente:{id:customerId,nome:'Nome informado pelo visitante',telefone:'(62) 99999-1234',endereco:'Rua de teste'},
    itens:[{produtoId:product.id,quantity:1,preco:10}],valorFrete:4,delivery:{pickup:false,lat:-16,lng:-49,address:{cep:'74000000',street:'Rua sintética',number:'10',neighborhood:'Centro'}},
    pagamento:{mode,forma:mode==='ONLINE_NOW'?'Online':'A combinar'},whatsappConsent:{accepted:true,version:'order-confirmation-v1'}};
  return {input,product,context:selected.data};
}
test('GUEST modalidades globais das lojas futuras confirmam retirada e entrega conforme configuração',async()=>{
  const schedule=Object.fromEntries(['sun','mon','tue','wed','thu','fri','sat'].map(day=>[day,{enabled:true,open:'00:00',close:'23:59'}]));
  const linksBefore=links;
  for(const [storeId,pickupEnabled,deliveryEnabled] of [
    ['future-pickup',true,false],['future-delivery',false,true],['future-both',true,true],
  ]) {
    const root='lojas/'+storeId;
    await db.doc(root).set({nome:'Loja sintética',ativo:true,storeConfigVersion:1});
    await db.doc(root+'/configuracoes/storefront').set({
      schemaVersion:1,catalog:{enabled:true,category:'Delivery'},pickup:{enabled:pickupEnabled},delivery:{enabled:deliveryEnabled},
    });
    await db.doc(root+'/configuracoes/config').set({
      timezone:'America/Sao_Paulo',schedule,manualOverride:{mode:'force_open'},
      frete:{lat:-16,lng:-49,valorPorKm:2,valorMinimoFrete:3},
    });
    const product=db.doc(root+'/produtos/fixture');
    await product.set({nome:'Sintético',ativo:true,status:'Ativo',preco:10,estoque:2});
    const context=await selectIdentity('guest',null,null,storeId);
    assert.equal(context.status,200);
    const sendGuest=async(payload)=>{
      const response=await originalFetch(base+'/checkout/confirmar',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
      return {status:response.status,data:await response.json()};
    };
    for(const [pickup,allowed] of [[true,pickupEnabled],[false,deliveryEnabled]]) {
      const request={
        lojaId:storeId,checkoutIdentityToken:context.data.token,idempotencyKey:storeId+'-order-'+pickup,
        cliente:{nome:'Visitante sintético',telefone:'62985559991',endereco:pickup?'Retirar na Loja':'Rua de teste'},
        itens:[{produtoId:'fixture',preco:10,quantity:1}],subtotal:10,valorFrete:pickup?0:4,
        delivery:{pickup},pagamento:{mode:'AGREED_LATER',forma:'A combinar'},
      };
      const beforeFreight=freightLookups;
      const result=await sendGuest(request);
      if(!allowed) {
        assert.equal(result.status,409,JSON.stringify(result));
        assert.equal(result.data.code,pickup?'PICKUP_UNAVAILABLE':'DELIVERY_UNAVAILABLE');
        assert.equal(freightLookups,beforeFreight);
        const legacyResponse=await originalFetch(base+'/pedidos',{method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify({...request,clienteEndereco:request.cliente.endereco})});
        assert.equal(legacyResponse.status,409);
        assert.equal((await legacyResponse.json()).code,pickup?'PICKUP_UNAVAILABLE':'DELIVERY_UNAVAILABLE');
        continue;
      }
      assert.equal(result.status,200,JSON.stringify(result));
      assert.equal(freightLookups-beforeFreight,pickup?0:1);
      const order=(await db.doc(root+'/pedidos/'+result.data.id).get()).data();
      assert.equal(order.tipoFrete,pickup?'retirada':'calculado');
      assert.equal(order.valorFrete,pickup?0:4);
      assert.equal(order.clienteId,null);
      assert.equal(order.paymentMode,'AGREED_LATER');
      const legacyChoice=await sendGuest({...request,pagamento:{forma:'Dinheiro'}});
      assert.equal(legacyChoice.status,403);
    }
    assert.equal((await db.collection(root+'/pedidos').get()).size,Number(pickupEnabled)+Number(deliveryEnabled));
    assert.equal((await product.get()).get('estoque'),2-Number(pickupEnabled)-Number(deliveryEnabled));
  }
  assert.equal(links,linksBefore);
});
test('GUEST criação pública compartilha política, idempotência e posse da tentativa',async()=>{
  const f=await guestFixture();
  const legacy={
    lojaId:store,
    checkoutIdentityToken:f.context.token,
    idempotencyKey:f.input.idempotencyKey,
    clienteNome:f.input.cliente.nome,
    clienteEndereco:'Retirar na Loja',
    telefone:f.input.cliente.telefone,
    itens:f.input.itens,
    subtotal:10,
    delivery:{pickup:true},
    valorFrete:0,
    formaPagamento:'A combinar',
  };
  const postLegacy=async(input)=>{
    const response=await originalFetch(base+'/pedidos',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(input)});
    return {status:response.status,data:await response.json()};
  };
  const checkout={
    lojaId:store,
    checkoutIdentityToken:f.context.token,
    idempotencyKey:legacy.idempotencyKey,
    cliente:{id:null,nome:legacy.clienteNome,endereco:legacy.clienteEndereco,telefone:legacy.telefone},
    itens:legacy.itens,
    subtotal:10,
    delivery:legacy.delivery,
    valorFrete:0,
    pagamento:{mode:'AGREED_LATER',forma:'A combinar'},
  };

  const orders=db.collection(`lojas/${store}/pedidos`);
  const previousOrders=(await orders.get()).size;
  const previousLinks=links;
  const previousFreight=freightLookups;
  assert.equal((await postLegacy({...legacy,idempotencyKey:undefined})).status,400);
  assert.equal((await postLegacy({...legacy,checkoutIdentityToken:identityToken})).status,403);
  assert.equal((await postLegacy({...legacy,formaPagamento:'Online'})).status,403);
  assert.equal((await send({...checkout,pagamento:{mode:'ONLINE_NOW',forma:'Online'}},null)).status,403);
  assert.equal((await orders.get()).size,previousOrders);

  const attempts=await Promise.all([
    postLegacy({...legacy,clienteId:customerId,ownerUid:'fixture-operator',origem:'fixture-operator',
      paymentStatus:'PAID',payment_status:'PAID',paymentMethod:'PIX'}),
    send({...checkout,origem:'fixture-operator'},null),
  ]);
  assert.equal(attempts[0].status,201,JSON.stringify(attempts[0]));
  assert.equal(attempts[1].status,200,JSON.stringify(attempts[1]));
  const id=attempts[0].data.id;
  assert.deepEqual(attempts[0].data,{id});
  assert.equal(attempts[1].data.id,id);
  assert.equal((await f.product.get()).get('estoque'),7);

  for(const response of [
    await postLegacy({...legacy,checkoutIdentityToken:undefined}),
    await send({...checkout,checkoutIdentityToken:undefined},null),
  ]) {
    assert.equal(response.status,403);
    assert.equal(response.data.code,'CHECKOUT_IDENTITY_REQUIRED');
    assert.equal(response.data.id,undefined);
    assert.equal(response.data.total,undefined);
  }
  for(const response of [
    await postLegacy({...legacy,clienteNome:'Outra operação'}),
    await send({...checkout,cliente:{...checkout.cliente,nome:'Outra operação'}},null),
  ]) {
    assert.equal(response.status,409);
    assert.equal(response.data.code,'CHECKOUT_ATTEMPT_CONFLICT');
  }

  const otherGuest=await selectIdentity('guest',null,null);
  assert.equal(otherGuest.status,200);
  const independent=await postLegacy({...legacy,checkoutIdentityToken:otherGuest.data.token});
  assert.equal(independent.status,201);
  assert.notEqual(independent.data.id,id);
  for(const orderId of [id,independent.data.id]) {
    const order=(await orders.doc(orderId).get()).data();
    assert.equal(order.checkoutIdentity.mode,'guest');
    assert.equal(order.clienteId,null);
    assert.equal(order.ownerUid,null);
    assert.equal(order.origem,'Cardapio Online');
    assert.equal(order.formaPagamento,'A combinar');
    assert.equal(order.paymentMode,'AGREED_LATER');
    assert.equal(order.paymentStatus,'PENDING');
    assert.equal(order.paymentMethod,null);
    assert.equal(order.paymentId,undefined);
    assert.equal(order.payment_status,undefined);
    assert.equal(order.tipoFrete,'retirada');
    assert.equal(order.valorFrete,0);
    assert.equal((await db.doc('checkoutPayments/'+orderId).get()).exists,false);
  }
  assert.equal((await orders.get()).size,previousOrders+2);
  assert.equal((await f.product.get()).get('estoque'),6);
  assert.equal(links,previousLinks);
  assert.equal(freightLookups,previousFreight);

  const otherStore='legacy-guest-other-store';
  await db.doc(`lojas/${otherStore}`).set({nome:'Outra loja sintética'});
  const config=(await db.doc(`lojas/${store}/configuracoes/config`).get()).data();
  await db.doc(`lojas/${otherStore}/configuracoes/config`).set(config);
  await db.doc(`lojas/${otherStore}/produtos/${f.product.id}`).set((await f.product.get()).data());
  const foreign=await postLegacy({...legacy,lojaId:otherStore});
  assert.equal(foreign.status,403);
  assert.equal(foreign.data.id,undefined);
  const other=await selectIdentity('guest',null,null,otherStore);
  assert.equal(other.status,200);
  const created=await postLegacy({...legacy,lojaId:otherStore,checkoutIdentityToken:other.data.token});
  assert.equal(created.status,201);
  assert.notEqual(created.data.id,id);
  assert.equal((await db.doc(`lojas/${otherStore}/pedidos/${created.data.id}`).get()).get('lojaId'),otherStore);
  assert.equal((await orders.doc(created.data.id).get()).exists,false);
});
test('GUEST subtotal omitido e explícito recuperam o mesmo pedido e snapshot entre rotas',async()=>{
  const previousLinks=links;
  for(const firstRoute of ['legacy','checkout','concurrent','legacy-snapshot']) {
    const {input,product}=await guestFixture();
    const checkout={...input,cliente:{id:null,nome:input.cliente.nome,endereco:input.cliente.endereco,telefone:input.cliente.telefone},
      distanciaFreteKm:2};
    const legacy={lojaId:store,checkoutIdentityToken:checkout.checkoutIdentityToken,idempotencyKey:checkout.idempotencyKey,
      clienteNome:checkout.cliente.nome,clienteEndereco:checkout.cliente.endereco,telefone:checkout.cliente.telefone,
      itens:checkout.itens,delivery:checkout.delivery,valorFrete:checkout.valorFrete,distanciaFreteKm:2};
    const postLegacy=async(payload=legacy)=>{
      const response=await originalFetch(base+'/pedidos',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
      return {status:response.status,data:await response.json()};
    };
    const orders=db.collection(`lojas/${store}/pedidos`);
    const beforeCount=(await orders.count().get()).data().count;
    let legacyResult,checkoutResult;
    if(firstRoute==='legacy' || firstRoute==='legacy-snapshot') {
      legacyResult=await postLegacy();
      assert.equal(legacyResult.status,201,JSON.stringify(legacyResult));
      if(firstRoute==='legacy-snapshot') {
        // A persisted order from the previous implementation hashed zero for legacy omission.
        const previousData={cliente:{...checkout.cliente,telefone:'62999991234'},itens:checkout.itens,cupom:null,
          subtotal:0,delivery:checkout.delivery,descontoInformado:0,paymentMode:'AGREED_LATER'};
        const previousFingerprint=require('node:crypto').createHash('sha256').update(JSON.stringify(previousData)).digest('hex');
        const ref=orders.doc(legacyResult.data.id);
        const historical=(await ref.get()).data();
        await db.doc('checkoutPayments/_confirmations/orders/'+ref.id).delete();
        await ref.delete();
        await ref.create({...historical,checkoutFingerprint:previousFingerprint});
      }
      checkoutResult=await send(checkout,null);
    } else if(firstRoute==='checkout') {
      checkoutResult=await send(checkout,null);
      legacyResult=await postLegacy();
    } else {
      [legacyResult,checkoutResult]=await Promise.all([postLegacy(),send(checkout,null)]);
    }
    assert.equal(legacyResult.status,201,JSON.stringify(legacyResult));
    assert.equal(checkoutResult.status,200,JSON.stringify(checkoutResult));
    const id=legacyResult.data.id;
    assert.deepEqual(legacyResult.data,{id});
    assert.equal(checkoutResult.data.id,id);
    const ref=orders.doc(id);
    const saved=(await ref.get()).data();
    assert.equal(saved.subtotal,10);
    assert.equal(saved.total,14);
    assert.equal(saved.frete,4);
    assert.equal(saved.distanciaFreteKm,2);
    assert.equal(saved.freteConfiguracao.valorPorKm,2);
    assert.equal(saved.paymentStatus,'PENDING');
    assert.equal(saved.paymentMethod,null);
    assert.equal((await db.doc('checkoutPayments/'+id).get()).exists,false);
    assert.equal((await product.get()).get('estoque'),7);

    for(const response of [
      await send({...checkout,subtotal:10.01},null),
      await postLegacy({...legacy,subtotal:0}),
      await postLegacy({...legacy,subtotal:null}),
      await postLegacy({...legacy,subtotal:'inválido'}),
      await send({...checkout,itens:[{...checkout.itens[0],quantity:2}]},null),
    ]) {
      assert.equal(response.status,409);
      assert.equal(response.data.code,'CHECKOUT_ATTEMPT_CONFLICT');
    }

    const configRef=db.doc(`lojas/${store}/configuracoes/config`);
    const config=(await configRef.get()).data();
    const freightBeforeReplay=freightLookups;
    try {
      await configRef.update({'frete.valorPorKm':9});
      await product.update({preco:30,estoque:0});
      const replay=await send(checkout,null);
      assert.equal(replay.status,200,JSON.stringify(replay));
      assert.deepEqual(replay.data,checkoutResult.data);
      assert.deepEqual(await postLegacy(),{status:201,data:{id}});
      assert.equal((await product.get()).get('estoque'),0);
      assert.equal(freightLookups,freightBeforeReplay);
      assert.deepEqual((await ref.get()).data(),saved);
      assert.equal((await orders.count().get()).data().count,beforeCount+1);
    } finally {
      await configRef.set(config);
    }
  }
  assert.equal(links,previousLinks);
});

test('GUEST recupera a confirmação original após edição administrativa autorizada',async()=>{
  const staffUid=customerId.slice('http-customer-'.length);
  const staff=db.doc('users/'+staffUid);
  await staff.set({role:'gerente',ativo:true,lojaIds:[store],permissions:{pedidos:true}});
  try {
    for(const {quantity,discount,historical} of [
      {quantity:2,discount:0},{quantity:1,discount:2},{quantity:2,discount:0,historical:true},
    ]) {
      const {input,product}=await guestFixture();
      const checkout={...input,cliente:{id:null,nome:input.cliente.nome,endereco:input.cliente.endereco,telefone:input.cliente.telefone},
        distanciaFreteKm:2};
      const original=await send(checkout,null);
      assert.equal(original.status,200,JSON.stringify(original));
      const id=original.data.id;
      const order=db.doc(`lojas/${store}/pedidos/${id}`);
      const confirmation=db.doc('checkoutPayments/_confirmations/orders/'+id);
      const originalConfirmation=(await confirmation.get()).data();
      if(historical) {
        const fixture=(await order.get()).data();
        await confirmation.delete();
        await order.delete();
        await order.create(fixture);
        assert.deepEqual(await send(checkout,null),original);
      }
      const edit={
        orderId:id,storeId:store,requestId:require('node:crypto').randomUUID(),
        expectedRevision:0,mode:'FULL',patch:{status:'Pendente',itens:[{...checkout.itens[0],quantity}],desconto:discount},
      };
      const editOrder=async(data)=>{
        const response=await originalFetch(base+'/adminOrderSave',{method:'POST',
          headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},body:JSON.stringify({data})});
        return {status:response.status,data:await response.json()};
      };
      const edited=await editOrder(edit);
      assert.equal(edited.status,200,JSON.stringify(edited));
      assert.equal(edited.data.result.revision,1);
      const current=(await order.get()).data();
      assert.equal(current.subtotal,10*quantity);
      assert.equal(current.desconto,discount);
      assert.equal(current.total,10*quantity-discount+4);
      assert.equal((await product.get()).get('estoque'),8-quantity);
      const freightBeforeReplay=freightLookups;
      const replay=await send(checkout,null);
      if(historical) {
        assert.equal(replay.status,409);
        assert.equal(replay.data.code,'CHECKOUT_ATTEMPT_CONFLICT');
        assert.match(replay.data.message,/confirmação original não está disponível/);
        assert.equal(replay.data.id,undefined);
        assert.equal(replay.data.total,undefined);
      } else {
        assert.equal(replay.status,200,JSON.stringify(replay));
        assert.deepEqual(replay.data,original.data);
      }
      const legacy=await originalFetch(base+'/pedidos',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
        ...checkout,subtotal:undefined,clienteNome:checkout.cliente.nome,clienteEndereco:checkout.cliente.endereco,
        telefone:checkout.cliente.telefone,
      })});
      if(historical) {
        assert.equal(legacy.status,409);
        assert.equal((await legacy.json()).code,'CHECKOUT_ATTEMPT_CONFLICT');
      } else {
        assert.equal(legacy.status,201);
        assert.deepEqual(await legacy.json(),{id});
      }
      assert.equal((await send({...checkout,subtotal:20},null)).status,409);
      assert.equal((await send({...checkout,itens:[{...checkout.itens[0],quantity:2}]},null)).status,409);
      const forbidden=await editOrder({...edit,expectedRevision:1,requestId:require('node:crypto').randomUUID(),
        patch:{...edit.patch,checkoutConfirmation:{total:0}}});
      assert.equal(forbidden.status,400,JSON.stringify(forbidden));
      assert.equal(forbidden.data.error.status,'INVALID_ARGUMENT');
      assert.equal(originalConfirmation.schemaVersion,1);
      assert.equal(originalConfirmation.response.total,original.data.total);
      assert.deepEqual((await confirmation.get()).data(),historical?undefined:originalConfirmation);
      assert.deepEqual((await order.get()).data(),current);
      assert.equal((await product.get()).get('estoque'),8-quantity);
      assert.equal(freightLookups,freightBeforeReplay);
    }
  } finally {
    await staff.delete();
  }
});

test('GUEST combinar usa só contato informado: telefone consistente, sem Customer/owner/alias ou dados privados',async()=>{
  const f=await guestFixture(),customer=db.doc('clientes/'+customerId),before=(await customer.get()).data();
  const count=(await db.collection('clientes').get()).size,identities=(await db.collection('customerAuthIdentities').get()).size,prior=links;
  for(const [i,phone] of ['62999991234','+5562999991234','(62) 99999-1234'].entries()) {
    const response=await send({...f.input,cliente:{...f.input.cliente,telefone:phone},idempotencyKey:f.input.idempotencyKey+'-'+i},i===0?token:i===1?anonymousToken:null);
    assert.equal(response.status,200,JSON.stringify(response));
    const order=(await db.doc('lojas/'+store+'/pedidos/'+response.data.id).get()).data();
    assert.equal(order.clienteId,null);assert.equal(order.ownerUid,null);assert.equal(order.telefone,'62999991234');
    assert.equal(order.paymentMode,'AGREED_LATER');assert.equal(order.paymentMethod,null);assert.equal(order.paymentStatus,'PENDING');
    assert.equal((await db.doc('checkoutPayments/'+response.data.id).get()).exists,false);
  }
  assert.equal(links,prior);assert.deepEqual((await customer.get()).data(),before);assert.equal((await db.collection('clientes').get()).size,count);
  assert.equal((await db.collection('customerAuthIdentities').get()).size,identities);
  const context=await require('./checkout-identity').createCheckoutIdentity({db}).read(f.context.token,store);
  assert.equal(context.mode,'guest');assert.equal(context.legacyCustomerId,null);assert.equal(context.ownerUid,null);
});

test('GUEST online bloqueia antes de pedido/estoque/link; campos e Auth ambiente não liberam cartão nem Pix-only fictício',async()=>{
 const f=await guestFixture('ONLINE_NOW'),prior=links,orders=(await db.collection('lojas/'+store+'/pedidos').get()).size;
 const payments=(await db.collection('checkoutPayments').get()).size;
 for(const bearer of [null,anonymousToken,token])for(const extra of [{},{mode:'strong_auth',checkoutIdentity:{mode:'strong_auth'},paymentMode:'AGREED_LATER'},
   {options:{payment_methods_enabled:['pix']},payment_methods_enabled:['pix'],apiKey:'inchk_fixture_only',pixOnly:true}]) {
   const r=await send({...f.input,...extra},bearer);
   assert.equal(r.status,403,JSON.stringify(r));assert.equal(r.data.code,'GUEST_PIX_ONLY_UNAVAILABLE');
 }
 assert.equal((await db.collection('lojas/'+store+'/pedidos').get()).size,orders);assert.equal((await db.collection('checkoutPayments').get()).size,payments);
 assert.equal(links,prior);assert.equal((await f.product.get()).get('estoque'),8);
 // Same attempt can choose the allowed offline mode after a controlled rejection.
 const offline=await send({...f.input,pagamento:{mode:'AGREED_LATER',forma:'A combinar'}},null);assert.equal(offline.status,200,JSON.stringify(offline));
 assert.equal((await f.product.get()).get('estoque'),7);assert.equal(links,prior);
});

test('Google real do emulador mantém Pix/cartão no contexto strong; visitante não herda esse login',async()=>{
 const sub='google-payment-fixture',email='google-payment@example.test';
 const jwt=Buffer.from(JSON.stringify({alg:'none',typ:'JWT'})).toString('base64url')+'.'+Buffer.from(JSON.stringify({sub,email,email_verified:true,name:'Google sintético',iss:'https://accounts.google.com',aud:'fixture',iat:Math.floor(Date.now()/1000),exp:Math.floor(Date.now()/1000)+3600})).toString('base64url')+'.';
 const login=await originalFetch('http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=demo-api-key',{
  method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({requestUri:'http://localhost',postBody:'id_token='+encodeURIComponent(jwt)+'&providerId=google.com',returnSecureToken:true})});
 const account=await login.json();assert.equal(login.status,200,JSON.stringify(account));
 const id='google-canonical-'+account.localId;
 await db.doc('clientes/'+id).set({authOwnerUid:account.localId,nome:'Google sintético',telefone:'62989990001'});
 await db.doc('customerAuthIdentities/'+digest('google',sub)).set({customerId:id,provider:'google',subject:sub,uid:account.localId});
 const identity=await selectIdentity('strong_auth',null,account.idToken);assert.equal(identity.status,200,JSON.stringify(identity));
 const prior=links;
 const created=await send({...body(),checkoutIdentityToken:identity.data.token,cliente:{id,nome:'Google sintético',telefone:'62989990001',endereco:'Retirar na Loja'},idempotencyKey:require('node:crypto').randomUUID(),pagamento:{mode:'ONLINE_NOW',forma:'Online'}},account.idToken);
 assert.equal(created.status,200,JSON.stringify(created));assert.equal(links,prior+1);
 assert.equal(linkBodies.at(-1).handle,'merchant-test');assert.equal(linkBodies.at(-1).options,undefined);
 const guest=await guestFixture('ONLINE_NOW'),denied=await send(guest.input,account.idToken);
 assert.equal(denied.status,403);assert.equal(denied.data.code,'GUEST_PIX_ONLY_UNAVAILABLE');assert.equal(links,prior+1);
});

test('a política guest não usa flags, chave falsa ou contexto financeiro de outra loja como bypass',async()=>{
 const other='guest-pix-isolation',f=await guestFixture('ONLINE_NOW'),prior=links;
 const ref=db.doc('lojas/'+other),config=db.doc('lojas/'+other+'/configuracoesInternas/infinitepay');
 await ref.set({nome:'Outra loja sintética'});await config.set({enabled:true,handle:'other-merchant',pixOnly:true,apiKey:'inchk_synthetic_only',redirectUrl:'https://other.invalid/return',webhookUrl:'https://other.invalid/webhook'});
 await db.doc('lojas/'+other+'/configuracoes/config').set({manualOverride:{mode:'force_open'},frete:{lat:-16,lng:-49,valorPorKm:2}});
 const selection=await selectIdentity('guest',null,null,other);assert.equal(selection.status,200);
 const originalConfig=(await db.doc('lojas/'+store+'/configuracoesInternas/infinitepay').get()).data();
 const denied=await send({...f.input,lojaId:other,checkoutIdentityToken:selection.data.token},null);
 assert.equal(denied.status,403);assert.equal(denied.data.code,'GUEST_PIX_ONLY_UNAVAILABLE');assert.equal(links,prior);
 assert.deepEqual((await db.doc('lojas/'+store+'/configuracoesInternas/infinitepay').get()).data(),originalConfig);
 assert.equal((await db.collection('lojas/'+other+'/pedidos').get()).empty,true);
});

// Model a historical guest payment using a synthetic previously authorized
// strong checkout, then replace only its synthetic ownership snapshot. This is
// test seeding, never an alternate production path for creating guest links.
async function historicalGuestPayment(f) {
 const selected=await selectIdentity('strong_auth');assert.equal(selected.status,200);
 const input={...f.input,checkoutIdentityToken:selected.data.token,cliente:{...f.input.cliente,id:customerId},pagamento:{mode:'ONLINE_NOW',forma:'Online'}};
 const r=await send(input);assert.equal(r.status,200,JSON.stringify(r));
 const identity={mode:'guest',customerId:null,contextPath:require('./checkout-identity').createCheckoutIdentity({db}).ref(f.context.token).path,revision:f.context.revision};
 const p=db.doc('checkoutPayments/'+r.data.paymentId),order=db.doc('lojas/'+store+'/pedidos/'+r.data.id);
 await p.update({ownerUid:null,checkoutIdentity:identity});await order.update({ownerUid:null,clienteId:null});
 return r;
}

test('GUEST combinar: pedido sem método/pagamento confirmado, gateway ou duplicidade de estoque',async()=>{
  const f=await guestFixture('AGREED_LATER'),prior=links;
  const input={...f.input,pagamento:{...f.input.pagamento,paymentMethod:'PIX',paymentStatus:'PAID'},status:'Finalizado',payment_status:'PAID'};
  const results=await Promise.all([send(input,null),send(input,null)]);
  for(const r of results)assert.equal(r.status,200,JSON.stringify(r));assert.equal(results[0].data.id,results[1].data.id);
  const id=results[0].data.id,order=(await db.doc(`lojas/${store}/pedidos/${id}`).get()).data();
  assert.equal(order.paymentMode,'AGREED_LATER');assert.equal(order.paymentMethod,null);assert.equal(order.paymentStatus,'PENDING');
  assert.equal(order.formaPagamento,'A combinar');assert.equal(order.status,'Pendente');assert.equal(order.clienteId,null);
  assert.equal((await f.product.get()).get('estoque'),7);assert.equal(links,prior);assert.equal((await db.doc('checkoutPayments/'+id).get()).exists,false);
  assert.equal((await send(input,null)).data.id,id);assert.equal((await f.product.get()).get('estoque'),7);
  assert.equal((await send({...input,pagamento:{mode:'ONLINE_NOW',forma:'Online'}},null)).status,403);
});
test('GUEST telefone inválido não grava pedido; correção com mesma chave conclui Combinar uma vez',async()=>{
 for(const mode of ['AGREED_LATER']){
  const f=await guestFixture(mode),priorLinks=links;
  const ordersBefore=(await db.collection(`lojas/${store}/pedidos`).get()).size;
  const invalid=await send({...f.input,cliente:{...f.input.cliente,telefone:'629'}},null);
  assert.equal(invalid.status,400);assert.equal(invalid.data.code,'CUSTOMER_PHONE_INVALID');
  assert.equal((await db.collection(`lojas/${store}/pedidos`).get()).size,ordersBefore);assert.equal((await f.product.get()).get('estoque'),8);assert.equal(links,priorLinks);
  const corrected={...f.input,cliente:{...f.input.cliente,telefone:'+55 (62) 98555-0001'}};
  const accepted=await send(corrected,null);assert.equal(accepted.status,200,JSON.stringify(accepted));
  assert.equal((await send(corrected,null)).data.id,accepted.data.id);
  assert.equal((await f.product.get()).get('estoque'),7);assert.equal(links,priorLinks+(mode==='ONLINE_NOW'?1:0));
  const order=(await db.doc(`lojas/${store}/pedidos/${accepted.data.id}`).get()).data();assert.equal(order.telefone,'62985550001');assert.equal(order.paymentMode,mode);
 }
});

test('GUEST combinar concorrente/replay mantém um pedido e recusa mudança de telefone na mesma chave',async()=>{
 const f=await guestFixture(),prior=links;
 const attempts=await Promise.all([send(f.input,null),send(f.input,null)]);
 assert.ok(attempts.every(r=>r.status===200),JSON.stringify(attempts));assert.equal(attempts[0].data.id,attempts[1].data.id);
 assert.equal(links,prior);assert.equal((await f.product.get()).get('estoque'),7);
 const replay=await send(f.input,null);assert.equal(replay.status,200);assert.equal(replay.data.id,attempts[0].data.id);
 const conflict=await send({...f.input,cliente:{...f.input.cliente,telefone:'62988887777'}},null);
 assert.equal(conflict.status,409);assert.equal(conflict.data.code,'CHECKOUT_ATTEMPT_CONFLICT');
});

test('GUEST com telefone novo compra sem criar/vincular cadastro e não reutiliza telefone inválido',async()=>{
  const f=await guestFixture(),count=(await db.collection('clientes').get()).size,prior=links;
  for(const telefone of ['abc','123','+15555555555','(00) 99999-0000']) {
    const denied=await send({...f.input,cliente:{...f.input.cliente,telefone}},null);assert.equal(denied.status,400,JSON.stringify(denied));
  }
  assert.equal(links,prior);assert.equal((await f.product.get()).get('estoque'),8);
  const good=await send({...f.input,cliente:{...f.input.cliente,telefone:'62981005566'}},null);assert.equal(good.status,200,JSON.stringify(good));
  assert.equal((await db.collection('clientes').get()).size,count);
  assert.equal((await db.doc(`lojas/${store}/pedidos/${good.data.id}`).get()).get('clienteId'),null);
});
test('GUEST exige contexto/revisão/loja válidos e não pode usar endereço salvo nem cupom por Customer',async()=>{
  const f=await guestFixture(),prior=links;
  for(const extra of [{checkoutIdentityToken:null},{checkoutIdentityToken:'f'.repeat(64)},
    {lojaId:'store-other'},{checkoutAddressId:'private-address',checkoutAddressRevision:1},{cupom:{codigo:'CHOICE'}},
    {pagamento:{mode:'ONLINE_NOW',forma:'Dinheiro'}}]) {
    const denied=await send({...f.input,...extra},null);assert.ok(denied.status>=400,JSON.stringify(denied));
  }
  const current=await selectIdentity('legacy_phone',f.context.token,null);assert.equal(current.status,200);
  assert.equal((await send(f.input,null)).status,403);assert.equal(links,prior);assert.equal((await f.product.get()).get('estoque'),8);
  await assert.rejects(()=>functions.customerAccount.run({auth:null,data:{checkoutIdentityToken:f.context.token}}));
  await assert.rejects(()=>functions.customerOrders.run({auth:null,data:{checkoutIdentityToken:f.context.token,customerId}}));
  const privateRead=await originalFetch(base+`/clientes/buscar?lojaId=${store}&telefone=62999991234`);
  assert.ok(privateRead.status>=400);
});
test('GUEST histórico: retorno autoriza somente seu pagamento; PAID exige payment_check e não herda Auth ambiente',async()=>{
  const f=await guestFixture(),g=await guestFixture();
  const created=await historicalGuestPayment(f),other=await historicalGuestPayment(g);assert.equal(created.status,200);assert.equal(other.status,200);
  const status=async extra=>{const r=await originalFetch(base+'/checkout/payment-status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({paymentId:created.data.paymentId,...extra})});return {status:r.status,data:await r.json()};};
  assert.equal((await status({})).status,404);
  assert.equal((await status({paymentReturnToken:other.data.paymentReturnToken})).status,404);
  const valid=await status({paymentReturnToken:created.data.paymentReturnToken});assert.equal(valid.status,200);
  assert.deepEqual(Object.keys(valid.data).sort(),['checkoutUrl','id','payment_status','requiresReview','storeId']);assert.equal(valid.data.checkoutUrl,null);assert.equal(valid.data.storeId,store);
  const refs={order_nsu:created.data.paymentId,transaction_nsu:'guest-confirmed-transaction',invoice_slug:'guest-confirmed-slug',event_type:'paid',paid:true};
  const event=()=>originalFetch(base+'/checkout/webhook',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(refs)});
  try {
    nextCheckResult={success:true,paid:false};assert.notEqual((await event()).status,200);
    assert.equal((await db.doc('checkoutPayments/'+created.data.paymentId).get()).get('payment_status'),'PENDING');
    nextCheckResult={success:true,paid:true,amount:1400,paid_amount:1400,capture_method:'pix'};
    assert.equal((await event()).status,200);assert.equal((await event()).status,200);
    const order=(await db.doc(`lojas/${store}/pedidos/${created.data.id}`).get()).data();
    assert.equal(order.payment_status,'PAID');assert.equal(order.paymentMethod,'PIX');assert.equal(order.ownerUid,null);assert.equal(order.clienteId,null);
    assert.equal((await f.product.get()).get('estoque'),7);
    assert.equal((await db.collection('checkoutReceipts').where('paymentId','==',created.data.paymentId).get()).size,1);
  } finally {nextCheckResult=null;}
});
test('GUEST não ignora preço, frete, estoque, loja inativa ou disponibilidade de fulfillment',async()=>{
  const f=await guestFixture(),prior=links;
  for(const extra of [{subtotal:1},{valorFrete:0},{itens:[{produtoId:f.product.id,quantity:20,preco:10}],subtotal:200}]) {
    const denied=await send({...f.input,...extra},null);assert.ok(denied.status>=400,JSON.stringify(denied));
  }
  const storeRef=db.doc('lojas/'+store),original=(await storeRef.get()).data(),definition=db.doc(`lojas/${store}/configuracoes/storefront`);
  try {
    await storeRef.set({...original,status:'INACTIVE'});assert.notEqual((await send(f.input,null)).status,200);
    await storeRef.set({...original,ativo:true,status:'ACTIVE',storeConfigVersion:1});
    await definition.set({schemaVersion:1,catalog:{enabled:true,category:'Delivery'},delivery:{enabled:false},pickup:{enabled:true},onlinePayment:{enabled:true}});
    const disabled=await send(f.input,null);assert.notEqual(disabled.status,200);
  } finally {await definition.delete();await storeRef.set(original);}
  assert.equal(links,prior);assert.equal((await f.product.get()).get('estoque'),8);
});

test('Guest troca para combinar somente depois de encerramento confirmado; chave nova não duplica reserva anterior',async()=>{
 const {inspectGuestPaymentAttempt,completeCheckoutAttempt}=await import('../crm/public/guest-payment-attempt.mjs');
 const f=await guestFixture(),priorLinks=links,created=await historicalGuestPayment(f);assert.equal(created.status,200,JSON.stringify(created));
 const key='doceria-payment-pending',values=new Map([[key,JSON.stringify({idempotencyKey:f.input.idempotencyKey,paymentId:created.data.paymentId})],['doceria-payment-return:'+created.data.paymentId,JSON.stringify({token:created.data.paymentReturnToken})]]);
 const storage={getItem:k=>values.get(k)||null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
 const request=async body=>{const r=await originalFetch(base+'/checkout/payment-status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});return {ok:r.ok,data:await r.json()};};
 const kept=values.get(key);assert.equal((await inspectGuestPaymentAttempt({storage,request})).registered,true);assert.equal(values.get(key),kept);
 assert.equal((await f.product.get()).get('estoque'),7);assert.equal(links,priorLinks+1);
 await db.doc('checkoutPayments/'+created.data.paymentId).update({expiresAt:admin.firestore.Timestamp.fromMillis(1)});
 const finished=await inspectGuestPaymentAttempt({storage,request});assert.equal(finished.registered,true);
 assert.equal(completeCheckoutAttempt({storage,attemptKey:f.input.idempotencyKey,orderId:finished.orderId,paymentId:finished.paymentId,storeId:store,mode:'ONLINE_NOW'}),true);assert.equal(values.has(key),false);
 assert.equal((await f.product.get()).get('estoque'),8);
 const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),source=fs.readFileSync(path.join(__dirname,'../crm/public/checkout-payment-client.js'),'utf8');
 const attempt=vm.runInNewContext(source.slice(source.indexOf('export function paymentAttempt'),source.indexOf('export function redirectToPayment')).replace('export ','')+';paymentAttempt;',{key,sessionStorage:storage,crypto:{randomUUID:require('node:crypto').randomUUID}});
 const fresh=attempt();assert.notEqual(fresh,f.input.idempotencyKey);assert.equal(attempt(),fresh);
 const input={...f.input,idempotencyKey:fresh,pagamento:{mode:'AGREED_LATER',forma:'A combinar'}};
 const offline=await send(input,null);assert.equal(offline.status,200,JSON.stringify(offline));assert.notEqual(offline.data.id,created.data.id);
 assert.equal((await send(input,null)).data.id,offline.data.id);assert.equal((await f.product.get()).get('estoque'),7);assert.equal(links,priorLinks+1);
 assert.equal((await db.doc(`lojas/${store}/pedidos/${created.data.id}`).get()).get('payment_status'),'EXPIRED');
 assert.equal((await db.doc(`lojas/${store}/pedidos/${offline.data.id}`).get()).get('paymentStatus'),'PENDING');
});

test('Guest com checkout online histórico inicia outra compra Combinar, sem cancelar ou reutilizar a primeira',async()=>{
 const {completeCheckoutAttempt}=await import('../crm/public/guest-payment-attempt.mjs');
 const f=await guestFixture(),priorLinks=links,created=await historicalGuestPayment(f);assert.equal(created.status,200,JSON.stringify(created));
 const key='doceria-payment-pending',values=new Map([[key,JSON.stringify({idempotencyKey:f.input.idempotencyKey})],['checkoutState_v1',JSON.stringify({storeId:store,cart:[{id:'product',quantity:1}]})]]);
 const storage={getItem:k=>values.get(k)||null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
 assert.equal(completeCheckoutAttempt({storage,attemptKey:f.input.idempotencyKey,orderId:created.data.id,paymentId:created.data.paymentId,paymentReturnToken:created.data.paymentReturnToken,storeId:store,mode:'ONLINE_NOW'}),true);
 assert.equal(values.has(key),false);assert.equal(values.has('checkoutState_v1'),false);assert.ok(values.has('doceria-payment-return:'+created.data.paymentId));
 const next={...f.input,idempotencyKey:require('node:crypto').randomUUID(),pagamento:{mode:'AGREED_LATER',forma:'A combinar'}};
 const offline=await send(next,null);assert.equal(offline.status,200,JSON.stringify(offline));assert.notEqual(offline.data.id,created.data.id);
 assert.equal((await send(next,null)).data.id,offline.data.id);assert.equal((await f.product.get()).get('estoque'),6);
 assert.equal(links,priorLinks+1);
 const old=(await db.doc('checkoutPayments/'+created.data.paymentId).get()).data();assert.equal(old.payment_status,'PENDING');assert.equal(old.reservation.state,'HELD');
 const order=(await db.doc(`lojas/${store}/pedidos/${offline.data.id}`).get()).data();assert.equal(order.paymentMode,'AGREED_LATER');assert.equal(order.paymentMethod,null);assert.equal(order.paymentStatus,'PENDING');
});

test('HTTP distingue loja fechada de configuração operacional indisponível',async()=>{
  const configRef=db.doc(`lojas/${store}/configuracoes/config`);
  const originalConfig=(await configRef.get()).data();
  const attempt=()=>send({...body(),idempotencyKey:`availability-${require('node:crypto').randomUUID()}`});
  const previousLinks=links;
  try {
    await configRef.delete();
    const missing=await attempt();
    assert.equal(missing.status,503,JSON.stringify(missing));
    assert.equal(missing.data.code,'CONFIG_UNAVAILABLE');
    const legacy=await originalFetch(base+`/pedidos?lojaId=${store}`,{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body())
    });
    assert.equal(legacy.status,503);
    assert.equal((await legacy.json()).code,'CONFIG_UNAVAILABLE');

    await configRef.set({timezone:'America/Sao_Paulo',manualOverride:{mode:'auto'},frete:originalConfig.frete});
    const noSchedule=await attempt();
    assert.equal(noSchedule.status,503,JSON.stringify(noSchedule));
    assert.equal(noSchedule.data.code,'CONFIG_UNAVAILABLE');

    await configRef.set({...originalConfig,manualOverride:{mode:'force_closed'}});
    const closed=await attempt();
    assert.equal(closed.status,403,JSON.stringify(closed));
    assert.equal(closed.data.code,'STORE_CLOSED');
    assert.equal(links,previousLinks);
  } finally {
    await configRef.set(originalConfig);
  }
});

test('confirmação HTTP avulsa persiste o ponto legado de entrega',async()=>{
  const {GoogleAuth}=require('google-auth-library');
  const previousProvider=process.env.FREIGHT_DISTANCE_PROVIDER;
  const previousGetClient=GoogleAuth.prototype.getClient;
  const previousGetProjectId=GoogleAuth.prototype.getProjectId;
  const providerFetch=global.fetch;
  const destinations=[];
  const point={lat:-16.1,lng:-49.2};
  const address='Rua sintetica';
  delete process.env.FREIGHT_DISTANCE_PROVIDER;
  GoogleAuth.prototype.getClient=async()=>({getAccessToken:async()=>({token:'synthetic-adc'})});
  GoogleAuth.prototype.getProjectId=async()=> 'demo-doceria-checkout';
  global.fetch=async(url,options)=>{
    assert.equal(options.headers.Authorization,'Bearer synthetic-adc');
    if (url.startsWith('https://geocode.googleapis.com/v4/geocode/')) {
      return new Response(JSON.stringify({results:[{
        placeId:'same-property',types:['street_address'],location:{latitude:-16.1001,longitude:-49.2},
      }]}));
    }
    assert.equal(url,'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix');
    destinations.push(JSON.parse(options.body).destinations[0].waypoint);
    return new Response(JSON.stringify([{condition:'ROUTE_EXISTS',distanceMeters:3271}]));
  };
  try {
    const f=await guestFixture();
    const response=await originalFetch(base+'/frete/calcular?lojaId='+store,{method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({clienteEndereco:address,checkoutIdentityToken:f.context.token}),
    });
    assert.equal(response.status,200);
    const quote=await response.json();
    assert.equal(quote.valorFrete,6.54);
    const order=await send({...f.input,cliente:{...f.input.cliente,endereco:address},
      deliveryPoint:undefined,delivery:{pickup:false,...point},
      valorFrete:quote.valorFrete,distanciaFreteKm:quote.distanciaKm,whatsappConsent:{accepted:false,version:'order-confirmation-v1'}},null);
    assert.equal(order.status,200,JSON.stringify(order.data));
    assert.equal(order.data.frete,6.54);
    const saved=(await db.doc('lojas/'+store+'/pedidos/'+order.data.id).get()).data();
    assert.equal(saved.distanciaFreteKm,3.271);
    assert.deepEqual(saved.checkoutIdentity.deliveryDestination,{address,point});
    assert.deepEqual(destinations.at(-1)?.location?.latLng,{latitude:point.lat,longitude:point.lng});
  } finally {
    if (previousProvider === undefined) delete process.env.FREIGHT_DISTANCE_PROVIDER;
    else process.env.FREIGHT_DISTANCE_PROVIDER=previousProvider;
    GoogleAuth.prototype.getClient=previousGetClient;
    GoogleAuth.prototype.getProjectId=previousGetProjectId;
    global.fetch=providerFetch;
  }
});

test('cotação e confirmação HTTP usam o ponto do mapa no Routes com ADC',async()=>{
  const {GoogleAuth}=require('google-auth-library');
  const previousProvider=process.env.FREIGHT_DISTANCE_PROVIDER;
  const previousGetClient=GoogleAuth.prototype.getClient;
  const previousGetProjectId=GoogleAuth.prototype.getProjectId;
  const providerFetch=global.fetch;
  const destinations=[];
  delete process.env.FREIGHT_DISTANCE_PROVIDER;
  GoogleAuth.prototype.getClient=async()=>({getAccessToken:async()=>({token:'synthetic-adc'})});
  GoogleAuth.prototype.getProjectId=async()=> 'demo-doceria-checkout';
  global.fetch=async(url,options)=>{
    if (url.startsWith('https://geocode.googleapis.com/v4/geocode/')) {
      assert.equal(options.headers.Authorization,'Bearer synthetic-adc');
      const path=decodeURIComponent(new URL(url).pathname);
      const placeId=path.includes('distante') || path.includes('/location/-16.3,') ? 'other-property' : 'same-property';
      return new Response(JSON.stringify({results:[{placeId,types:['street_address']}]}));
    }
    assert.equal(url,'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix');
    assert.equal(options.headers.Authorization,'Bearer synthetic-adc');
    const point=JSON.parse(options.body).destinations[0].waypoint.location.latLng;
    destinations.push(point);
    return new Response(JSON.stringify([{condition:'ROUTE_EXISTS',distanceMeters:point.latitude === -16.1 ? 3271 : 5000}]));
  };
  try {
    const f=await guestFixture();
    const quotePoint=async (deliveryPoint, checkoutIdentityToken=f.context.token)=> {
      const response=await originalFetch(base+'/frete/calcular?lojaId='+store,{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify({clienteEndereco:'Rua sintetica',deliveryPoint,checkoutIdentityToken})});
      return {status:response.status,quote:await response.json()};
    };
    const point={lat:-16.1,lng:-49.2};
    assert.equal((await quotePoint(point,null)).status,403);
    const {status,quote}=await quotePoint(point);
    assert.equal(status,200);
    assert.equal(quote.distanciaKm,3.271);
    assert.equal(quote.valorFrete,6.54);
    assert.equal((await quotePoint({lat:-16.2,lng:-49.2})).quote.valorFrete,10);
    assert.equal((await quotePoint({lat:91,lng:-49.2})).status,409);
    const request={...f.input,cliente:{...f.input.cliente,endereco:'Rua sintetica'},
      delivery:{pickup:false,...point},deliveryPoint:point,valorFrete:quote.valorFrete,distanciaFreteKm:quote.distanciaKm};
    const incompatible=await send({...request,cliente:{...request.cliente,endereco:'Rua distante'}},null);
    assert.equal(incompatible.status,409,JSON.stringify(incompatible.data));
    assert.equal((await f.product.get()).get('estoque'),8);
    const moved={lat:-16.3,lng:-49.2};
    const changedPoint=await send({...request,deliveryPoint:moved,delivery:{pickup:false,...moved}},null);
    assert.equal(changedPoint.status,409);
    const otherEntrance={lat:-16.2,lng:-49.2};
    const stalePrice=await send({...request,deliveryPoint:otherEntrance,delivery:{pickup:false,...otherEntrance}},null);
    assert.equal(stalePrice.status,409);
    const order=await send(request,null);
    assert.equal(order.status,200,JSON.stringify(order.data));
    assert.equal(order.data.frete,6.54);
    const saved=(await db.doc('lojas/'+store+'/pedidos/'+order.data.id).get()).data();
    assert.equal(saved.distanciaFreteKm,3.271);
    assert.deepEqual(saved.checkoutIdentity.deliveryDestination,{address:'Rua sintetica',point});
    assert.equal(saved.clienteEndereco,'Rua sintetica');
    const staff=db.doc('users/'+customerId.slice('http-customer-'.length));
    await staff.set({role:'gerente',ativo:true,lojaIds:[store],permissions:{pedidos:true}});
    try {
      const edited=await originalFetch(base+'/adminOrderSave',{method:'POST',
        headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
        body:JSON.stringify({data:{orderId:order.data.id,storeId:store,requestId:require('node:crypto').randomUUID(),
          expectedRevision:0,mode:'FULL',patch:{status:'Pendente',itens:[{...request.itens[0],quantity:2}],desconto:0}}})});
      assert.equal(edited.status,200,await edited.text());
      assert.deepEqual(await send(request,null),order);
      const editedOrder=(await db.doc('lojas/'+store+'/pedidos/'+order.data.id).get()).data();
      assert.equal(editedOrder.subtotal,20);
      assert.deepEqual(editedOrder.checkoutIdentity.deliveryDestination,saved.checkoutIdentity.deliveryDestination);
    } finally { await staff.delete(); }
    assert.deepEqual(destinations,[
      {latitude:-16.1,longitude:-49.2},{latitude:-16.2,longitude:-49.2},
      {latitude:-16.2,longitude:-49.2},{latitude:-16.1,longitude:-49.2},
    ]);
  } finally {
    process.env.FREIGHT_DISTANCE_PROVIDER=previousProvider;
    GoogleAuth.prototype.getClient=previousGetClient;
    GoogleAuth.prototype.getProjectId=previousGetProjectId;
    global.fetch=providerFetch;
  }
});

test('checkout V2: novos valores exigem aceite e retry preserva o pedido', async () => {
  const f = await guestFixture();
  const request = {...f.input, delivery: {pickup: false},
    whatsappConsent: {accepted: false, version: 'order-confirmation-v1'},
    acceptedQuote: {freightMode: 'PRICED', freightCents: 400, subtotalCents: 1000, discountCents: 0, totalCents: 1400}};
  const post = async (payload, route = '/checkout/v2/confirmar') => {
    const result = await originalFetch(base + route, {method: 'POST',
      headers: {'Content-Type': 'application/json'}, body: JSON.stringify(payload)});
    return {status: result.status, data: await result.json()};
  };
  const linksBefore = links;
  const orderCount = async () => (await db.collection('lojas').doc(store).collection('pedidos').get()).size;
  const countBefore = await orderCount();
  for (const quote of [
    {...request.acceptedQuote, totalCents: 1300},
    {...request.acceptedQuote, freightMode: 'AGREED_LATER'},
    {...request.acceptedQuote, subtotalCents: 1100, discountCents: 100},
  ]) {
    const rejected = await post({...request, acceptedQuote: quote});
    assert.equal(rejected.status, 409, JSON.stringify(rejected.data));
    assert.equal((await f.product.get()).get('estoque'), 8);
    assert.equal(await orderCount(), countBefore);
  }
  const original = await post(request);
  assert.equal(original.status, 200, JSON.stringify(original.data));
  assert.equal(original.data.total, 14);
  assert.deepEqual(await post(request), original);
  assert.equal((await f.product.get()).get('estoque'), 7);
  assert.equal(await orderCount(), countBefore + 1);
  const next = {...request, idempotencyKey: require('node:crypto').randomUUID()};
  const priorProject = process.env.GCLOUD_PROJECT;
  const priorPause = process.env.DEV_CHECKOUT_PAUSE;
  const beforeMaps = freightLookups;
  try {
    // Only the handler's configuration changes; Firestore and Auth remain on the demo emulators.
    process.env.GCLOUD_PROJECT = 'crmdoceria-9959e';
    process.env.DEV_CHECKOUT_PAUSE = 'all';
    assert.deepEqual(await post(request), original);
    for (const route of ['/checkout/v2/confirmar', '/checkout/confirmar', '/pedidos']) {
      const paused = await post(next, route);
      assert.equal(paused.status, 503, JSON.stringify(paused.data));
      assert.equal(paused.data.code, 'CHECKOUT_PAUSED');
    }
    assert.equal(freightLookups, beforeMaps);
    assert.equal(await orderCount(), countBefore + 1);
    assert.equal((await f.product.get()).get('estoque'), 7);
    process.env.DEV_CHECKOUT_PAUSE = 'legacy';
    for (const route of ['/checkout/confirmar', '/pedidos']) {
      const paused = await post(next, route);
      assert.equal(paused.status, 503, JSON.stringify(paused.data));
      assert.match(paused.data.message, /mesma aba/);
    }
    assert.deepEqual(await post(request, '/checkout/confirmar'), original);
    assert.equal((await post(next)).status, 200);
    process.env.GCLOUD_PROJECT = priorProject;
    const outsideDev = {...next,idempotencyKey: require('node:crypto').randomUUID()};
    assert.equal((await post(outsideDev, '/checkout/confirmar')).status, 200);
  } finally {
    process.env.GCLOUD_PROJECT = priorProject;
    if (priorPause === undefined) delete process.env.DEV_CHECKOUT_PAUSE;
    else process.env.DEV_CHECKOUT_PAUSE = priorPause;
  }
  assert.equal(await orderCount(), countBefore + 3);
  assert.equal((await f.product.get()).get('estoque'), 5);
  assert.equal(links, linksBefore);
});

test('checkout V2: ponte preserva replay e ponto ao voltar o provedor de rotas', async () => {
  const {GoogleAuth}=require('google-auth-library');
  const previousProvider=process.env.FREIGHT_DISTANCE_PROVIDER;
  const previousFetch=global.fetch;
  const previousGetClient=GoogleAuth.prototype.getClient;
  const previousGetProjectId=GoogleAuth.prototype.getProjectId;
  const point={lat:-16.1,lng:-49.2};
  const destinations=[];
  try {
    process.env.FREIGHT_DISTANCE_PROVIDER='routes';
    GoogleAuth.prototype.getClient=async()=>({getAccessToken:async()=>({token:'synthetic-adc'})});
    GoogleAuth.prototype.getProjectId=async()=> 'demo-doceria-checkout';
    global.fetch=async (url, options)=>{
      if (url.startsWith('https://geocode.googleapis.com/')) return new Response(JSON.stringify({results:[{placeId:'fixture-address',types:['street_address']}]}));
      if (url.startsWith('https://routes.googleapis.com/')) {
        const p=JSON.parse(options.body).destinations[0].waypoint.location.latLng;
        destinations.push(['routes',p.latitude,p.longitude]);
        return new Response(JSON.stringify([{condition:'ROUTE_EXISTS',distanceMeters:2000}]));
      }
      if (url.startsWith('https://maps.googleapis.com/maps/api/distancematrix/json?')) {
        const coordinates=new URL(url).searchParams.get('destinations').split(',').map(Number);
        destinations.push(['legacy',...coordinates]);
        return new Response(JSON.stringify({status:'OK',rows:[{elements:[{status:'OK',distance:{value:3000}}]}]}));
      }
      return previousFetch(url, options);
    };
    const f=await guestFixture();
    const input={...f.input, deliveryPoint:point, delivery:{pickup:false,...point},
      whatsappConsent:{accepted:false,version:'order-confirmation-v1'},
      acceptedQuote:{freightMode:'PRICED',freightCents:400,subtotalCents:1000,discountCents:0,totalCents:1400}};
    const post=async payload=>{
      const response=await originalFetch(base+'/checkout/v2/confirmar',{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
      return {status:response.status,data:await response.json()};
    };
    const first=await post(input);
    assert.equal(first.status,200,JSON.stringify(first.data));
    assert.equal(first.data.total,14);
    process.env.FREIGHT_DISTANCE_PROVIDER='legacy';
    assert.deepEqual(await post(input),first);
    assert.deepEqual(destinations,[['routes',point.lat,point.lng]]);
    const next={...input,idempotencyKey:require('node:crypto').randomUUID()};
    const priorQuote=await post(next);
    assert.equal(priorQuote.status,409,JSON.stringify(priorQuote.data));
    assert.equal((await f.product.get()).get('estoque'),7);
    const refreshed=await post({...next,valorFrete:6,acceptedQuote:{...input.acceptedQuote,freightCents:600,totalCents:1600}});
    assert.equal(refreshed.status,200,JSON.stringify(refreshed.data));
    assert.equal(refreshed.data.total,16);
    assert.notEqual(refreshed.data.id,first.data.id);
    assert.equal((await f.product.get()).get('estoque'),6);
    assert.deepEqual(destinations,[['routes',point.lat,point.lng],['legacy',point.lat,point.lng],['legacy',point.lat,point.lng]]);
  } finally {
    if(previousProvider===undefined) delete process.env.FREIGHT_DISTANCE_PROVIDER;
    else process.env.FREIGHT_DISTANCE_PROVIDER=previousProvider;
    GoogleAuth.prototype.getClient=previousGetClient;
    GoogleAuth.prototype.getProjectId=previousGetProjectId;
    global.fetch=previousFetch;
  }
});
