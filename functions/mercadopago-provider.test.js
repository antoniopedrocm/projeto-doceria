const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHmac}=require('node:crypto');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');
const {DEV_PROJECT,STORES,createMercadoPagoCredentials}=require('./mercadopago-credentials');
const {MercadoPagoProvider,assertOrder,buildOrder,normalizeOrder,verifyWebhook,validateCheckoutUrl}=require('./mercadopago-provider');
const {assertAccess}=require('./mercadopago-payments');
const {activeProvider,canUseInfinitePay}=require('./online-payment-settings');
const {fakeId,orderFixture}=require('./mercadopago.test-fixture');
const [matriz,garavelo]=Object.keys(STORES);
const reference='a'.repeat(64);
const config=(storeId,n)=>({storeId,environment:'test',collectorId:String(n),applicationId:String(n+20),
  accessToken:'APP_USR-LOCAL_ONLY_'+n,webhookSecret:'fixture-test-webhook-'+n});
const settings=config(matriz,100);
const neighbour=config(garavelo,200);
const order=orderFixture({reference,settings});
const key='0e30e5db-77c9-4cc9-a446-0b7f790789a2';
const now=1795806000000;

function fakeSecrets(configs,projectId=DEV_PROJECT) {
  return createMercadoPagoCredentials({projectId,client:{accessSecretVersion:async ({name})=>{
    const store=Object.keys(STORES).find(candidate=>name.includes('/'+STORES[candidate]+'/'));
    if (!configs[store]) throw Object.assign(new Error(),{code:5});
    return [{name:name.replace('/latest','/7'),payload:{data:Buffer.from(JSON.stringify(configs[store]))}}];
  }}});
}

test('provider default and undefined historical records preserve InfinitePay',()=>{
  assert.equal(activeProvider(),'infinitepay');
  assert.equal(canUseInfinitePay({handle:'historic'}),true);
  assert.equal(canUseInfinitePay({handle:'historic',paymentProvider:'mercadopago'}),false);
  assert.equal(canUseInfinitePay({}),false);
});

test('credentials remain separate and pinned in DEV',async()=>{
  const secrets=fakeSecrets({[matriz]:settings,[garavelo]:neighbour});
  assert.equal((await secrets.forNewPayment(matriz)).collectorId,settings.collectorId);
  assert.equal((await secrets.forNewPayment(garavelo)).collectorId,neighbour.collectorId);
  assert.equal((await secrets.read(matriz)).version,'7');
  assert.equal((await secrets.read(matriz,'7')).accessToken,settings.accessToken);
  await assert.rejects(()=>secrets.read(matriz,'../other'),{code:'MP_UNAVAILABLE'});
  await assert.rejects(()=>fakeSecrets({[matriz]:settings},'ana-guimaraes').read(matriz),{code:'MP_UNAVAILABLE'});
});

test('missing, obsolete, crossed or shared credentials fail closed',async()=>{
  await assert.rejects(()=>fakeSecrets({}).read(matriz),{code:'MP_SECRET_MISSING'});
  assert.equal((await fakeSecrets({[matriz]:settings}).forNewPayment(matriz)).collectorId,settings.collectorId);
  await assert.rejects(()=>fakeSecrets({[matriz]:neighbour}).read(matriz),{code:'MP_CONFIG_INVALID'});
  await assert.rejects(()=>fakeSecrets({[matriz]:{...settings,accessToken:'TEST-PREVIOUS_CONTRACT'}}).read(matriz),{code:'MP_CONFIG_INVALID'});
  for (const field of ['accessToken','webhookSecret','collectorId','applicationId']) {
    const duplicate={...neighbour,[field]:settings[field]};
    await assert.rejects(()=>fakeSecrets({[matriz]:settings,[garavelo]:duplicate}).forNewPayment(matriz),{code:'MP_ACCOUNTS_NOT_ISOLATED'});
  }
});

test('Orders payload builds decimal cents from canonical coupons and freight and uses hosted callbacks',()=>{
  const canonical={itens:[{produtoId:'bolo',nome:'Bolo',price:0,preco:19.85,quantity:3},
    {produtoId:'doce',nome:'Doce',preco:4.99,quantity:4}],subtotal:79.51,desconto:9.99,valorFrete:7.5};
  const make=(data,amount)=>buildOrder({id:reference,payment:{amount},order:data,redirectUrl:'https://dev.invalid/return',expirationSeconds:90});
  const body=make(canonical,7702);
  assert.equal(body.type,'online');
  assert.equal(body.processing_mode,'manual');
  assert.equal(body.capture_mode,'automatic_async');
  assert.equal(body.total_amount,'77.02');
  assert.equal(body.items.reduce((sum,item)=>sum+Math.round(item.unit_price*100)*item.quantity,0),7702);
  assert.equal(body.items.at(-1).title,'Frete');
  assert.equal(body.items.every(item=>/^\d+\.\d{2}$/.test(item.unit_price)),true);
  assert.equal(body.config.online.success_url,body.config.online.pending_url);
  assert.equal(body.expiration_time,'PT90S');
  for (const methodType of ['ticket','account_money','wallet']) assert.ok(body.config.payment_method.not_allowed_types.includes(methodType));
  assert.equal(make({...canonical,valorFrete:null},6952).items.some(item=>item.title==='Frete'),false);
  assert.throws(()=>make(canonical,1),{code:'MP_INVALID_ORDER'});
  assert.equal(Object.hasOwn(body,'notification_url'),false);
  assert.equal(Object.hasOwn(body,'transactions'),false);
});

test('hosted checkout remains limited to the verified strong customer',()=>{
  assert.doesNotThrow(()=>assertAccess('strong_auth'));
  for (const type of ['guest','legacy_phone',undefined]) assert.throws(()=>assertAccess(type),{code:'MP_STRONG_AUTH_REQUIRED'});
});

test('Orders client verifies the sandbox seller and uses the official idempotency header',async()=>{
  let seller={id:settings.collectorId,site_id:'MLB',tags:['test_user']};
  const calls=[];
  const client=new MercadoPagoProvider({fetchImpl:async (url,options)=>{
    calls.push({url,options});
    return Response.json(url.endsWith('/users/me')?seller:order);
  }});
  await client.verifyAccount(settings);
  seller={...seller,tags:[]};
  await assert.rejects(()=>client.verifyAccount(settings),{code:'MP_TEST_ACCOUNT_REQUIRED'});
  const payload={external_reference:reference};
  assert.equal((await client.create(payload,settings,key)).id,order.id);
  assert.equal(calls.at(-1).url,'https://api.mercadopago.com/v1/orders');
  assert.equal(calls.at(-1).options.headers['X-Idempotency-Key'],key);
  assert.equal(calls.at(-1).options.redirect,'error');
  await assert.rejects(()=>client.create(payload,settings,'bad'),{code:'MP_INVALID_IDEMPOTENCY_KEY'});
  await client.getOrder(order.id,settings);
  assert.equal(calls.at(-1).url,'https://api.mercadopago.com/v1/orders/'+order.id);
});

test('only the exact Brazilian sandbox order URL and matching seller application pass',()=>{
  assert.equal(validateCheckoutUrl(order.checkout_url,order.id),order.checkout_url);
  for (const url of [order.checkout_url.replace('.com.br','.com.br.invalid'),
    order.checkout_url.replace('/redirect','/other'),order.checkout_url.replace('ORDTST','ORD'),
    order.checkout_url+'&order_id='+order.id]) assert.throws(()=>validateCheckoutUrl(url,order.id),{code:'MP_INVALID_URL'});
  for (const patch of [{user_id:neighbour.collectorId},{integration_data:{application_id:neighbour.applicationId}},
    {id:order.id.replace('ORDTST','ORD')},{currency:'USD'},{total_amount:'55.00'},{processing_mode:'automatic'}]) {
    assert.throws(()=>assertOrder({...order,...patch},{reference,settings,amount:1000}),{code:'MP_ORDER_MISMATCH'});
  }
});

test('browser redirects the official Orders URL and preserves InfinitePay URL handling',()=>{
  const source=readFileSync(join(__dirname,'../crm/public/checkout-payment-client.js'),'utf8');
  const code=source.slice(source.indexOf('export function paymentCheckoutUrl'),source.indexOf('export function paymentAttempt'));
  const redirect=runInNewContext(code.replace('export ','')+';paymentCheckoutUrl',{URL});
  assert.equal(redirect(order.checkout_url,'mercadopago'),order.checkout_url);
  assert.equal(redirect('https://buy.infinitepay.io/test','infinitepay'),'https://buy.infinitepay.io/test');
  assert.throws(()=>redirect(order.checkout_url.replace('ORDTST','ORD'),'mercadopago'),/Link de pagamento inválido/);
  assert.throws(()=>redirect(order.checkout_url+'&order_id='+order.id,'mercadopago'),/Link de pagamento inválido/);
});

test('search is bounded by reference and date and then reads the exact sandbox order',async()=>{
  let matches=[{id:order.id,external_reference:reference}];
  let query;
  const client=new MercadoPagoProvider({fetchImpl:async url=>{
    if (url.includes('?')) {query=new URL(url); return Response.json({data:matches});}
    assert.equal(url,'https://api.mercadopago.com/v1/orders/'+order.id);
    return Response.json(order);
  }});
  assert.equal((await client.findOrder(reference,now-1000,settings,now)).id,order.id);
  assert.equal(query.searchParams.get('external_reference'),reference);
  assert.equal(query.searchParams.get('limit'),'2');
  assert.ok(query.searchParams.get('begin_date'));
  assert.ok(query.searchParams.get('end_date'));
  matches=[order,{...order,id:fakeId('ORDTST',2)}];
  await assert.rejects(()=>client.findOrder(reference,now-1000,settings,now),{code:'MP_MULTIPLE_ORDERS'});
});

test('REST errors and rate limits remain sanitized',async()=>{
  const erroring=new MercadoPagoProvider({fetchImpl:async()=>{throw new Error(settings.accessToken);}});
  await assert.rejects(()=>erroring.getOrder(order.id,settings),e=>e.code==='MP_API_UNAVAILABLE' && !e.message.includes(settings.accessToken));
  const limited=new MercadoPagoProvider({fetchImpl:async()=>new Response(settings.accessToken,{status:429,headers:{'Retry-After':'14'}})});
  await assert.rejects(()=>limited.getOrder(order.id,settings),{providerStatus:429,retryAfterMs:14000});
});

test('Orders webhook signature rejects expired, tampered and production IDs',()=>{
  const id=order.id,requestId='request-test';
  const v1=createHmac('sha256',settings.webhookSecret).update('id:'+id.toLowerCase()+';request-id:'+requestId+';ts:'+now+';').digest('hex');
  const valid={id,requestId,signature:'ts='+now+',v1='+v1,secret:settings.webhookSecret,now};
  assert.equal(verifyWebhook(valid),true);
  for (const change of [{signature:null},{requestId:'different'},{id:id.replace('ORDTST','ORD')},
    {secret:neighbour.webhookSecret},{now:now+901000}]) assert.equal(verifyWebhook({...valid,...change}),false);
});

test('final reversals require agreement across the order, payment and financial record',()=>{
  const raw=orderFixture({reference,settings,status:'processed',detail:'accredited'});
  const payment=raw.transactions.payments[0];
  const refund={id:fakeId('REF',1),status:'processed',amount:'10.00',transaction_id:payment.id};
  const refunded={...raw,status:'refunded',status_detail:'refunded',transactions:{payments:[payment],refunds:[refund]}};
  assert.equal(normalizeOrder(refunded).mismatch,'MP_REFUND_REQUIRES_REVIEW');
  refunded.transactions.payments=[{...payment,status:'refunded',status_detail:'refunded'}];
  assert.equal(normalizeOrder(refunded).mismatch,null);
  const chargeback={...raw,status:'charged_back',status_detail:'settled',transactions:{
    payments:[{...payment,status:'charged_back',status_detail:'settled'}],
    chargebacks:[{transaction_id:payment.id,status:'in_process'}],
  }};
  assert.equal(normalizeOrder(chargeback).mismatch,'MP_DISPUTE_REQUIRES_REVIEW');
  chargeback.transactions.chargebacks[0].status='settled';
  assert.equal(normalizeOrder(chargeback).mismatch,null);
});

test('order state and payment transaction must both prove full settlement',()=>{
  const paid=orderFixture({reference,settings,status:'processed',detail:'accredited'});
  assert.equal(normalizeOrder(paid).status,'PAID');
  assert.equal(normalizeOrder(paid).method,'PIX');
  assert.equal(normalizeOrder(paid).mismatch,null);
  assert.equal(normalizeOrder({...paid,transactions:{payments:[]}}).mismatch,'MP_SETTLEMENT_MISMATCH');
  assert.equal(normalizeOrder({...paid,total_paid_amount:'1.00'}).mismatch,'MP_SETTLEMENT_MISMATCH');
  const entry=paid.transactions.payments[0];
  assert.equal(normalizeOrder({...paid,transactions:{payments:[entry,{...entry,id:fakeId('PAY',3)}]}}).mismatch,'MP_MULTIPLE_SETTLED_TRANSACTIONS');
  for (const [status,detail,expected] of [['created','created','PENDING'],['action_required','waiting_payment','PENDING'],
    ['action_required','waiting_capture','IN_PROCESS'],['processing','in_process','IN_PROCESS'],['failed','insufficient_amount','REJECTED'],
    ['canceled','canceled','CANCELLED'],['expired','expired','EXPIRED']]) {
    assert.equal(normalizeOrder({...order,status,status_detail:detail}).status,expected);
  }
});
