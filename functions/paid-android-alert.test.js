'use strict';
const test=require('node:test'), a=require('node:assert/strict');
const {loadPaidAndroidRecipients, buildPaidAndroidMessage}=require('./paid-android-alert');
const {claimOnlineOrderNotification}=require('./checkout-notification');

const sid='ba571c66-160c-4a9f-9b6f-f94acc85593b';
const uid='operator-a', store='store-a';
const token=(override={})=>({id:'android_terminal_install-a',data:()=>({
  token:'fcm-registered',registrationSource:'android_order_terminal',platform:'android',
  uid,sessionId:sid,activeStoreId:store,status:'active',contextRevision:4,installationId:'installation-a',
  installationSecretHash:'synthetic-test-hash',...override,
})});
const profile={ativo:true,role:'gerente',lojaIds:[store]};
const fixture=({stored={},operator={},session={}, docs=[token()]}={})=>{
  const now=Date.now();
  const data={
    ['users/'+uid]:{...profile,...operator},
    ['users/'+uid+'/androidOrderTerminalSessions/'+sid]:{
      uid,sessionId:sid,activeStoreId:store,status:'active',contextRevision:4,expiresAtMillis:now+60000,
      installationId:'installation-a',installationSecretHash:'synthetic-test-hash',...session,
    },
    ...stored,
  };
  const ref=path=>({path,collection:n=>({doc:id=>ref(path+'/'+n+'/'+id)})});
  const snap=r=>({ref:r,id:r.path.split('/').at(-1),data:()=>data[r.path]});
  const db={collection:n=>({doc:id=>ref(n+'/'+id)}),getAll:async(...refs)=>refs.reverse().map(snap)};
  return {now,run:(storeId=store)=>loadPaidAndroidRecipients({db,tokenDocs:docs,storeId,now})};
};
test('uses registered token, authenticated same-store context and data-only Android payload',async()=>{
  const [recipient]=await fixture().run();
  a.equal(recipient.token,'fcm-registered');
  const out=buildPaidAndroidMessage({recipient,eventId:'synthetic-paid',order:{},orderId:'order-a',
    storeId:store,orderRevision:91,pendingCount:2,storeOpen:true,storeName:'Loja A'});
  a.equal(out.token,'fcm-registered');a.equal(out.notification,undefined);
  a.deepEqual(Object.fromEntries(['eventId','targetUid','sessionId','contextRevision','revision','storeId','alertAllowed'].map(k=>[k,out.data[k]])),
      {eventId:'synthetic-paid',targetUid:uid,sessionId:sid,contextRevision:'4',revision:'91',storeId:store,alertAllowed:'true'});
  a(Object.values(out.data).every(v=>typeof v==='string'));
});
test('stale session, revoked operator, wrong store, missing binding and old tokens all fail closed',async()=>{
  const rejected=[
    fixture({session:{status:'revoked'}}).run(),fixture({session:{expiresAtMillis:1}}).run(),
    fixture({session:{contextRevision:3}}).run(),fixture({session:{activeStoreId:'store-b'}}).run(),
    fixture({session:{installationId:'other'}}).run(),fixture({session:{installationSecretHash:''}}).run(),
    fixture({operator:{ativo:false}}).run(),fixture({operator:{lojaIds:['store-b']}}).run(),fixture().run('store-b'),
    fixture({docs:[token({token:''})]}).run(),fixture({docs:[token({token:'android_terminal_install-a'})]}).run(),
    fixture({docs:[token({registrationSource:''})]}).run(),
  ];
  for (const result of await Promise.all(rejected)) a.deepEqual(result,[]);
});
test('deduplicates same binding, quarantines cross-store ambiguity, and honors operational pause',async()=>{
  const duplicate=fixture({docs:[token(),token()],stored:{['users/'+uid+'/alarmPauses/'+store]:{pausedUntil:{toMillis:()=>Date.now()+20000}}}});
  const recipients=await duplicate.run();a.equal(recipients.length,1);a(recipients[0].pausedUntil>0);
  const msg=buildPaidAndroidMessage({recipient:recipients[0],eventId:'e',order:{},orderId:'order-a',storeId:store,
    orderRevision:12,pendingCount:1,storeOpen:true});
  a.equal(msg.data.alertAllowed,'false');
  a.deepEqual(await fixture({docs:[token(),token({activeStoreId:'store-b'})]}).run(),[]);
  a.deepEqual(await fixture({docs:[token(),token({token:'fcm-rotated'})]}).run(),[]);
});
test('allocates exactly one monotonic revision in the existing paid claim; never claims a cancelled order',async()=>{
  const key='synthetic-id', path='lojas/'+store+'/pedidos/order-a', std='lojas/'+store+'/configuracoesInternas/orderTerminal';
  const orderRef={path},orderRevisionRef={path:std};
  const docs=new Map([[path,{paymentId:key,payment_status:'PAID',order_status:'CONFIRMED'}],
    ['checkoutPayments/'+key,{orderPath:path,payment_status:'PAID'}],[std,{revision:18}]]);
  const db={collection:n=>({doc:i=>({path:n+'/'+i})}),runTransaction:cb=>cb({
    get:async r=>({exists:docs.has(r.path),data:()=>docs.get(r.path)}),
    set:(ref,value)=>docs.set(ref.path,value),create:(ref,value)=>{a(!docs.has(ref.path));docs.set(ref.path,value);},
  })};
  const terminalPendingCount={path:'fake-transaction-aggregate'};
  docs.set(terminalPendingCount.path,{count:6});
  const args={db,orderRef,paymentId:key,orderRevisionRef,terminalPendingCount};
  a.deepEqual(await claimOnlineOrderNotification(args),{orderRevision:19,pendingCount:6});
  a.equal(await claimOnlineOrderNotification(args),false);a.equal(docs.get(std).revision,19);
  docs.delete('checkoutNotificationAttempts/'+key);
  docs.get(path).order_status='CANCELLED';a.equal(await claimOnlineOrderNotification(args),false);
  await a.rejects(claimOnlineOrderNotification({...args,orderRevisionRef:{path:'lojas/other/configuracoesInternas/orderTerminal'}}));
});


test('paid PWA still gets its first attempt after Android throw; changed native alias is filtered',async(t)=>{
  const fs=require('node:fs'),vm=require('node:vm'),p=require('node:path');
  const raw=fs.readFileSync(p.join(__dirname,'index.js'),'utf8');
  const source=raw.slice(raw.indexOf('exports.notifyNewOrder = onDocumentWritten('),raw.indexOf('Object.assign(exports, createCaixaFunctions'));
  const native=token();
  const web=(id, uid='web-user')=>({id,data:()=>({platform:'web',uid,lojaId:store})});
  const response={successCount:1,failureCount:0,responses:[{success:true}]};
  const paid={paymentId:'synthetic-payment',payment_status:'PAID',order_status:'CONFIRMED',status:'Pendente'};
  for(const {name, latestAlias, webFailures, claimError, expected} of [
    {name:'throws on native send before valid web send',expected:['web-token']},
    {name:'new native alias removes web device before dispatch',latestAlias:true,expected:[]},
    {name:'total web failure stays in review',webFailures:true,expected:['web-token']},
    {name:'transactional aggregate failure preserves PWA',claimError:true,expected:['web-token']},
  ]) await t.test(name,async()=>{
    let reads=0,claims=0;
    const seen=[],states=[];
    const doc=(path)=>({path,get:async()=>({exists:true,data:()=>({nome:'Fixture A'})}),
      collection:n=>({doc:id=>doc(path+'/'+n+'/'+id),where:()=>({count:()=>({fakeAggregate:true})})}),
      update:async data=>states.push(data.state)});
    const scope={
      exports:{},onDocumentWritten:(_,handler)=>handler, checkoutPayments:{syncOrderStatus:async()=>{}},
      shouldNotifyOrder:require('./checkout-reservation').shouldNotifyOrder, nativeToken:require('./paid-android-alert').nativeToken,
      loadPaidAndroidRecipients:async()=>[{token:'fcm-registered',uid,sessionId:sid,contextRevision:4,pausedUntil:0}],
      buildPaidAndroidMessage, getStoreAvailability:()=> 'OPEN',
      claimOnlineOrderNotification:async ({orderRevisionRef})=>{
        claims++;
        if(orderRevisionRef && claimError) throw Error('mock aggregate unavailable');
        return orderRevisionRef?{orderRevision:25,pendingCount:1}:true;
      },
      db:{collection:n=>({get:async()=>{
        reads++;
        return {docs:[native,web('web-token'),...((reads>=3&&latestAlias)?[token({token:'web-token'})]:[])]};
      },doc:id=>doc(n+'/'+id)})},
      admin:{messaging:()=>({
        sendEach:async()=>{if(webFailures)return response;throw Error('mock ambiguous native send');},
        sendEachForMulticast:async m=>{seen.push(...m.tokens);return webFailures?
          {successCount:0,failureCount:1,responses:[{success:false,error:{code:'mock'}}]}:response;},
      })},
      logger:{info(){},warn(){},error(){}},FieldValue:{serverTimestamp:()=>0},
    };
    vm.runInNewContext(source,scope);
    await scope.exports.notifyNewOrder({params:{lojaId:store,pedidoId:'order-a'},data:{
      before:{data:()=>({payment_status:'PENDING'})},after:{data:()=>paid,ref:{
        path:'lojas/'+store+'/pedidos/order-a',get:async()=>({data:()=>paid}),
      }},
    }});
    a.deepEqual(seen,expected);a.deepEqual(states,['REVIEW']);
    a.equal(claims,claimError?2:1);
  });
});
