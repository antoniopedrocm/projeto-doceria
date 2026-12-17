import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as deliveryPolicy from '../public/checkout-delivery-destination.mjs';
import {createRequire} from 'node:module';
const {JSDOM}=createRequire(import.meta.url)('../node_modules/jsdom');
const html=fs.readFileSync(new URL('../public/cardapio.html',import.meta.url),'utf8');
const part=(from,to)=>{const start=html.indexOf(from);assert.ok(start>=0,from);return html.slice(start,html.indexOf(to,start));};
function fixture(t) {
 const dom=new JSDOM(html,{url:'https://example.test/cardapio-matriz'});t.after(()=>dom.window.close());
 const {window}=dom,document=window.document,storage=window.sessionStorage;
 const state={mode:'guest',revision:1,token:'fixture-token'};
 const env={...deliveryPolicy,window,document,sessionStorage:storage,Number,console:{warn(){},error(){}},
  guestFulfillmentSelect:document.getElementById('guest-fulfillment'),
  CHECKOUT_STORAGE_KEY:'checkoutState_v1',STORE_ID:'fixture-store',cartHydrated:true,preservedCartStoreId:null,
  cart:[{id:'fixture-product',nome:'Produto sintético',preco:1,quantity:1}],reorderOwnerUid:null,
  currentClient:null,allProducts:[],pendingOrderDetails:{},appliedCupom:null,addressStep:1,
  createInitialGuestAddressFlowState:()=>({currentStep:1,locationConfirmed:false,formData:{}}),
  getAuth:()=>({currentUser:null}),app:{},selectedAddressText:document.createElement('span'),
  checkoutIdentity:{ready:async()=>{},get:()=>({...state}),select:async mode=>{state.mode=mode;state.revision++;}},
  syncCheckoutPayment(){},showToast(){},clearCheckoutBlockingIssue(){},setCheckoutBlockingIssue(){},
  cartCount:document.getElementById('cart-count'),cartSubtotal:document.getElementById('cart-subtotal'),cartTotal:document.getElementById('cart-total'),
  cartDiscount:document.getElementById('cart-discount'),cartDiscountLine:document.getElementById('discount-line'),
  cartShipping:document.getElementById('cart-shipping'),cartShippingLine:document.getElementById('shipping-line'),
  renderCart(){env.updateCartInfo();},updateAllSummaries(){env.updateCartInfo();env.updateGuestSummary();},
  showGuestMapWarning(){},syncGuestAddressFlowState(){},normalizeGuestLatLng:coords=>coords && Number.isFinite(coords.lat) && Number.isFinite(coords.lng)?{...coords}:null};
 vm.createContext(env);
 vm.runInContext(part('const invalidateCheckoutFreight =','function persistCheckoutState(')+';globalThis.invalidateCheckoutFreight=invalidateCheckoutFreight;globalThis.applyCheckoutFreight=applyCheckoutFreight;',env);
 vm.runInContext(part('function persistCheckoutState(','window.persistCheckoutState = persistCheckoutState;'),env);
 vm.runInContext(part('function chargedFreight(','function updateAllSummaries('),env);
 vm.runInContext(part('function updateCartInfo()','// Funções de Navegação'),env);
 vm.runInContext(part('function updateGuestSummary()','window.updateGuestSummary = updateGuestSummary;'),env);
 vm.runInContext(part('let guestMap, guestGeocoder, guestPlaceAutocomplete, guestMapIdleListener;', 'window.calcularFreteParaEndereco = calcularFreteParaEndereco;'),env);
 vm.runInContext(part('async function selectWeakCheckout(','const CHECKOUT_STORAGE_KEY'),env);
 Object.assign(window,{persistCheckoutState:env.persistCheckoutState,updateGuestSummary:env.updateGuestSummary,
  updateAllSummaries:env.updateAllSummaries,showToast(){},clearCheckoutBlockingIssue(){},setCheckoutBlockingIssue(){},
  freightQuoteState:'UNQUOTED',guestFreightGeneration:0,valorFrete:0,freteACombinar:false,
  guestCurrentLatLng:{lat:-16,lng:-49},guestManualAddressLocationConfirmed:true,
  guestAddressFlowState:{currentStep:3,locationConfirmed:true,formData:{street:'Rua sintética'}},
  calcularFreteParaEndereco:async()=>({valorFrete:4,distanciaKm:2})});
 const draft={street:'Rua Planejada',number:'1271',neighborhood:'Centro',city:'Goiânia',zip:'74000000',nickname:'Teste'};
 env.applyGuestAddressFormData(draft);window.guestAddressStep=3;
 const quote=(point=window.guestCurrentLatLng)=>{env.syncGuestMarker(point);env.showGuestAddressStep(3);return window.updateGuestShippingAndSummary();};
 return {env,window,document,storage,state,quote,draft};
}
test('refresh ignora cotação antiga, preservando carrinho/endereço e chave idempotente',t=>{
 const f=fixture(t),key=JSON.stringify({idempotencyKey:'same-fixture-key'});
 f.storage.setItem('doceria-payment-pending',key);
 f.storage.setItem('checkoutState_v1',JSON.stringify({storeId:'fixture-store',cart:f.env.cart,
  guestCurrentLatLng:{lat:-16,lng:-49},guestManualAddressLocationConfirmed:true,
  guestAddressFlowState:{currentStep:3,locationConfirmed:true,formData:{street:'Rua sintética'}},valorFrete:11.48,distanciaFreteKm:8}));
 f.env.restoreCheckoutState();
 assert.equal(f.window.valorFrete,0);assert.equal(f.window.distanciaFreteKm,null);
 assert.equal(f.env.cart.length,1);assert.equal(f.window.guestAddressFlowState.formData.street,'Rua sintética');
 assert.equal(f.storage.getItem('doceria-payment-pending'),key);
 assert.doesNotMatch(f.document.getElementById('cart-total').textContent,/12\.48/);
 assert.match(f.document.getElementById('cart-shipping').textContent,/calcular/i);
});
test('persistência preserva rascunho, nunca cotação numérica nem distância calculada',t=>{
 const f=fixture(t);f.window.valorFrete=11.48;f.window.distanciaFreteKm=8;f.env.persistCheckoutState();
 const saved=JSON.parse(f.storage.getItem('checkoutState_v1'));
 assert.equal(saved.valorFrete,undefined);assert.equal(saved.distanciaFreteKm,undefined);
 assert.equal(saved.cart.length,1);assert.equal(saved.guestAddressFlowState.formData.street,'Rua sintética');
});
test('selecionar visitante invalida o frete compartilhado de checkout anterior',async t=>{
 const f=fixture(t);f.window.valorFrete=11.48;f.window.freightQuoteState='READY';
 await f.env.selectWeakCheckout('guest');f.env.updateAllSummaries();
 assert.equal(f.window.valorFrete,0);assert.equal(f.window.freightQuoteState,'UNQUOTED');
 assert.match(f.document.getElementById('guest-total').textContent,/frete/i);
});
test('nova cotação mostra Calculando sem somar frete antigo, depois aplica resposta atual',async t=>{
 const f=fixture(t);let resolve;f.window.calcularFreteParaEndereco=()=>new Promise(r=>{resolve=r;});
 f.window.valorFrete=11.48;f.window.freightQuoteState='READY';
 const pending=f.quote({lat:-16,lng:-49});
 assert.equal(f.window.valorFrete,0);assert.match(f.document.getElementById('guest-shipping').textContent,/Calculando/);
 assert.doesNotMatch(f.document.getElementById('guest-total').textContent,/12\.48/);
 await new Promise(setImmediate);resolve({valorFrete:4,distanciaKm:2});await pending;
 assert.equal(f.window.valorFrete,4);assert.equal(f.window.freightQuoteState,'READY');
 assert.match(f.document.getElementById('guest-shipping').textContent,/4\.00/);
});
test('resposta atrasada de endereço anterior não substitui o frete do endereço novo',async t=>{
 const f=fixture(t),requests=[];f.window.calcularFreteParaEndereco=()=>new Promise(resolve=>requests.push(resolve));
 const a=f.quote({lat:-16,lng:-49});await new Promise(setImmediate);
 const b=f.quote({lat:-17,lng:-48});await new Promise(setImmediate);
 requests[1]({valorFrete:8,distanciaKm:3});await b;
 requests[0]({valorFrete:11.48,distanciaKm:8});await a;
 assert.equal(f.window.valorFrete,8);assert.equal(f.window.distanciaFreteKm,3);
});
test('mudança de contexto invalida resposta de frete que estava em andamento',async t=>{
 const f=fixture(t);let resolve;f.window.calcularFreteParaEndereco=()=>new Promise(r=>{resolve=r;});
 const pending=f.quote({lat:-16,lng:-49});
 await new Promise(setImmediate);await f.env.selectWeakCheckout('legacy_phone');resolve({valorFrete:11.48});await pending;
 assert.equal(f.window.valorFrete,0);assert.notEqual(f.window.freightQuoteState,'READY');
});
test('falha/valor inválido não vira frete grátis confirmado nem restaura valor anterior',async t=>{
 for(const response of [{valorFrete:null},{valorFrete:-1},{valorFrete:'4'},new Error('network fixture')]){
  const f=fixture(t);f.window.valorFrete=11.48;
  f.window.calcularFreteParaEndereco=async()=>{if(response instanceof Error)throw response;return response;};
  await f.quote({lat:-16,lng:-49});
  assert.equal(f.window.valorFrete,0);assert.equal(f.window.freightQuoteState,'ERROR');
  assert.match(f.document.getElementById('guest-shipping').textContent,/calcular|validar|confirmar/i);
  assert.match(f.document.getElementById('guest-total').textContent,/frete/i);
 }
});
test('editar o endereço cotado invalida frete; nome e telefone não mudam destino',async t=>{
 const f=fixture(t);
 await f.quote();
 f.document.getElementById('guest-name').dispatchEvent(new f.window.Event('input'));
 assert.equal(f.window.valorFrete,4);assert.equal(f.window.guestManualAddressLocationConfirmed,true);
 for(const field of ['guest-address-street','guest-address-zip','guest-address-nickname']){
  await f.quote();
  const el=f.document.getElementById(field);el.value+=' A';
  el.dispatchEvent(new f.window.Event('input'));
  assert.equal(f.window.valorFrete,0);assert.equal(f.window.guestManualAddressLocationConfirmed,false);
 }
});
test('falha atrasada não apaga cotação nova e frete zero legítimo continua válido',async t=>{
 const f=fixture(t),requests=[];f.window.calcularFreteParaEndereco=()=>new Promise((resolve,reject)=>requests.push({resolve,reject}));
 const a=f.quote({lat:-16,lng:-49});await new Promise(setImmediate);
 const b=f.quote({lat:-17,lng:-48});await new Promise(setImmediate);
 requests[1].resolve({valorFrete:0,distanciaKm:0});await b;
 requests[0].reject(new Error('late fixture'));await a;
 assert.equal(f.window.freightQuoteState,'READY');assert.equal(f.window.valorFrete,0);
 assert.equal(f.document.getElementById('guest-shipping').textContent,'R$ 0,00');
 assert.doesNotMatch(f.document.getElementById('guest-total').textContent,/\+ frete/);
});
test('retomar destino explicitamente aceito recota uma vez, sem mapa; legado não recota',async t=>{
 const f=fixture(t);let quoted=0,maps=0;
 f.window.calcularFreteParaEndereco=async()=>{quoted++;return {valorFrete:5};};
 f.window.initGuestAddressMap=async()=>{maps++;};
 vm.runInContext('initGuestAddressStep1Search=async()=>{};',f.env);
 f.window.guestAddressFlowState={currentStep:3,formData:f.draft};
 await f.window.initGuestAddressFlow();
 assert.equal(quoted,0);
 f.window.resumingVerifiedGuestDestination={formData:f.draft,point:{...f.window.guestCurrentLatLng}};
 await f.window.initGuestAddressFlow();
 assert.equal(quoted,1);assert.equal(maps,0);assert.equal(f.window.valorFrete,5);
});
test('callback de mapa oculto após confirmação não altera endereço ou cotação',async t=>{
 const f=fixture(t);let callback;
 f.env.callbackHolder=fn=>{callback=fn;};
 vm.runInContext('guestGeocoder={geocode:(_,fn)=>callbackHolder(fn)};',f.env);
 f.env.showGuestAddressStep(2);f.env.reverseGeocodeGuest({lat:-16,lng:-49});
 await f.quote();callback([{formatted_address:'Rua Divergente'}],'OK');
 assert.equal(f.window.readGuestDeliveryDraft().street,f.draft.street);
 assert.equal(f.window.valorFrete,4);assert.equal(f.window.guestManualAddressLocationConfirmed,true);
});
test('checkout da outra loja não restaura carrinho/endereço/cotação da loja anterior',t=>{
 const f=fixture(t);f.storage.setItem('checkoutState_v1',JSON.stringify({storeId:'other-store',cart:[{id:'other-product',preco:5,quantity:1}],valorFrete:11.48}));
 f.env.restoreCheckoutState();
 assert.equal(f.env.preservedCartStoreId,'other-store');assert.equal(f.env.cart[0].id,'fixture-product');assert.equal(f.window.valorFrete,0);
 assert.equal(JSON.parse(f.storage.getItem('checkoutState_v1')).storeId,'other-store');
});
test('revalidação antes da confirmação não aplica resposta de endereço já alterado',async t=>{
 const f=fixture(t);let resolve;
 Object.assign(f.env,{ensureCheckoutNotBlocked(){},API_BASE_URL:'http://fixture.invalid',savedAddressFields:()=>({}),
  fetch:()=>new Promise(r=>{resolve=r;}),revalidateCartProductsBeforeSubmit:async()=>{}});
 vm.runInContext(part('async function revalidateCheckoutBeforeFinalSubmit(','const invalidateCheckoutFreight ='),f.env);
 const pending=f.env.revalidateCheckoutBeforeFinalSubmit({clienteEndereco:'Endereço sintético'});
 f.env.invalidateCheckoutFreight();resolve({ok:true,json:async()=>({valorFrete:11.48})});
 await assert.rejects(pending,/endereço mudou/);assert.equal(f.window.valorFrete,0);
});
test('reversa atrasada mantém rua e número selecionados, sem cancelar cotação em andamento',async t=>{
 const f=fixture(t);let callback,resolve;
 f.env.callbackHolder=fn=>{callback=fn;};
 vm.runInContext('guestGeocoder={geocode:(_,fn)=>callbackHolder(fn)};',f.env);
 f.env.showGuestAddressStep(2);f.env.reverseGeocodeGuest({lat:-16,lng:-49});
 f.window.calcularFreteParaEndereco=()=>new Promise(r=>{resolve=r;});
 const pending=f.quote();await new Promise(setImmediate);
 callback([{formatted_address:'Rua Divergente, 11'}],'OK');resolve({valorFrete:4});await pending;
 assert.match(f.document.getElementById('guest-destination-notice').textContent,/diferente do endereço informado/);
 assert.equal(f.window.readGuestDeliveryDraft().street,f.draft.street);
 assert.equal(f.window.readGuestDeliveryDraft().number,f.draft.number);
 assert.equal(f.window.valorFrete,4);assert.equal(f.window.freightQuoteState,'READY');
});
test('reversa atrasada de pino anterior não modifica endereço; requisição do mesmo ponto é única',t=>{
 const f=fixture(t),callbacks=[];
 f.env.callbackHolder=fn=>callbacks.push(fn);
 vm.runInContext('guestGeocoder={geocode:(_,fn)=>callbackHolder(fn)};',f.env);
 f.env.showGuestAddressStep(2);
 f.env.reverseGeocodeGuest({lat:-16,lng:-49});f.env.reverseGeocodeGuest({lat:-16,lng:-49});
 f.env.syncGuestMarker({lat:-17,lng:-48});f.env.reverseGeocodeGuest({lat:-17,lng:-48});
 assert.equal(callbacks.length,2);
 callbacks[1]([{formatted_address:'Rua Nova'}],'OK');callbacks[0]([{formatted_address:'Rua Velha'}],'OK');
 assert.match(f.document.getElementById('guest-destination-notice').textContent,/Nova/);
 assert.doesNotMatch(f.document.getElementById('guest-destination-notice').textContent,/Velha/);
 assert.equal(f.window.readGuestDeliveryDraft().street,f.draft.street);
 assert.equal(f.window.guestCurrentLatLng.lat,-17);
});
test('conclusão/limpeza do rascunho retira frete sem apagar a prova da tentativa',t=>{
 const f=fixture(t);f.env.applyCheckoutFreight({valorFrete:11.48});f.env.persistCheckoutState();
 f.storage.setItem('doceria-payment-pending',JSON.stringify({idempotencyKey:'preserved-fixture'}));
 f.env.clearCheckoutState();f.env.updateAllSummaries();
 assert.equal(f.window.valorFrete,0);assert.equal(f.window.freightQuoteState,'UNQUOTED');
 assert.equal(f.storage.getItem('checkoutState_v1'),null);assert.notEqual(f.storage.getItem('doceria-payment-pending'),null);
 assert.match(f.document.getElementById('cart-shipping').textContent,/calcular/i);
});
test('recompra inicia carrinho sem herdar cotação READY do pedido anterior',t=>{
 const f=fixture(t);f.env.applyCheckoutFreight({valorFrete:11.48});f.window.addressFlowState={};
 Object.assign(f.env,{checkoutBlockingIssue:null,resetWhatsAppConsent(){},paymentMethodSelect:null,guestPaymentMethodSelect:null,
  paymentCupomInput:null,paymentCupomMessage:null,paymentError:null,paymentVerifyCupomButton:null});
 vm.runInContext(part('function applyReorderCart(','const reorderCart='),f.env);
 f.env.applyReorderCart({items:[{id:'new-fixture',nome:'Novo item sintético',preco:3,quantity:1}],products:[],uid:null});
 assert.equal(f.window.valorFrete,0);assert.equal(f.window.freightQuoteState,'UNQUOTED');assert.equal(f.env.cart[0].id,'new-fixture');
 assert.equal(f.document.getElementById('cart-total').textContent,'R$ 3.00 + frete');
});
test('uma confirmação por destino envia endereço exato, ponto e token; ainda sem total a pagar',async t=>{
 const f=fixture(t),requests=[];let resolve;
 f.window.calcularFreteParaEndereco=(point,address,token)=>new Promise(r=>{requests.push({point,address,token});resolve=r;});
 const a=f.quote(),b=f.quote();await new Promise(setImmediate);
 assert.equal(requests.length,1);assert.equal(requests[0].address,f.window.guestDeliveryAddress());
 assert.equal(requests[0].point.lat,-16);assert.equal(requests[0].token,'fixture-token');
 assert.match(f.document.getElementById('guest-total-label').textContent,/provisório/);
 resolve({valorFrete:4,distanciaKm:2});await a;await b;
 assert.equal(f.window.guestDeliveryIsVerified(),true);
 assert.match(f.document.getElementById('guest-total-label').textContent,/Total a pagar/);
 });
 test('mudança real invalida a cotação e ignora uma resposta em andamento',async t=>{
 const f=fixture(t);let resolve;
 f.window.calcularFreteParaEndereco=()=>new Promise(r=>{resolve=r;});
 const quote=f.quote();await new Promise(setImmediate);
 f.env.showGuestAddressStep(2);f.env.syncGuestMarker({lat:-16.001,lng:-49});
 assert.equal(f.window.guestManualAddressLocationConfirmed,false);
 resolve({valorFrete:4,distanciaKm:2});await quote;
 assert.equal(f.window.valorFrete,0);assert.equal(f.window.guestDeliveryIsVerified(),false);
 });
test('a página inteira carrega: script que importa regra compartilhada é módulo',async ()=>{
 const {spawnSync}=await import('node:child_process');
 const names=['cardapio.html','cardapio-matriz.html','cardapio-garavelo.html','cardapio-festa.html'];
 const parsed=new Set();
 for(const name of names){
  const source=fs.readFileSync(new URL('../public/'+name,import.meta.url),'utf8');
  const scripts=[...source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  const guest=scripts.find(m=>m[2].includes("from './checkout-delivery-destination.mjs'"));
  assert.ok(guest && /type="module"/.test(guest[1]),name);
  if(parsed.has(source)) continue;
  parsed.add(source);
  for(const [,attributes,code] of scripts){
   if(!code.trim())continue;
   if(!/type="module"/.test(attributes)) assert.doesNotThrow(()=>new vm.Script(code),name);
   else{
    const proc=spawnSync(process.execPath,['--input-type=module','--check'],{input:code,encoding:'utf8'});
    assert.equal(proc.status,0,proc.stderr||name);
   }
  }
 }
});
