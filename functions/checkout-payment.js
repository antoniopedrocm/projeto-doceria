const crypto = require('node:crypto');
const {FieldValue} = require('firebase-admin/firestore');
const {readReservation, settleReservation, operationalState} = require('./checkout-reservation');
const logger = require('firebase-functions/logger');
const {readErrorBody, diagnostic} = require('./infinitepay-diagnostics');
const {inspectPaymentSignal,PROVIDER_EVENT_NAMES} = require('./payment-signal-policy');
const {canReadPayment}=require('./payment-return-auth');
const {createFinancialEvents}=require('./payment-financial-events');
const {createPaymentVerification}=require('./payment-verification');
const {assertOnlinePaymentAccess}=require('./checkout-payment-access');
const {card1xSnapshot}=require('./card-1x-fee-policy');
const {createCardFeeCredentials}=require('./card-1x-fee-credentials');
const {createMercadoPagoPayments,assertAccess:assertMercadoPagoAccess,isOrdersPayment,hasCheckoutLink}=require('./mercadopago-payments');
const {INFINITEPAY,MERCADOPAGO,selectionRef,activeProvider,canUseInfinitePay}=require('./online-payment-settings');
function paymentError(message, httpStatus = 409) {return Object.assign(new Error(message), {httpStatus});}
const cents = value => {const n = Math.round(Number(value)*100);if (!Number.isSafeInteger(n) || n <= 0) throw paymentError('Valor de pagamento inválido.',400);return n;};
function assertPaid(result, expectedAmount) {
  if (result?.success !== true || result?.paid !== true) throw paymentError('Pagamento ainda não confirmado.');
  if (!Number.isSafeInteger(result.amount) || result.amount !== expectedAmount || !Number.isSafeInteger(result.paid_amount) || result.paid_amount < expectedAmount) throw paymentError('Valor recebido não corresponde ao pedido.');
  if (!['pix','credit_card'].includes(result.capture_method)) throw paymentError('Forma de pagamento não reconhecida.');
}
function validateCheckoutUrl(raw){const url=new URL(raw);if(url.protocol!=='https:'||url.username||url.password||(url.port&&url.port!=='443')||!(url.hostname==='infinitepay.io'||url.hostname.endsWith('.infinitepay.io')||url.hostname==='checkout.infinitepay.com.br'))throw paymentError('Link de pagamento inválido.',502);return url.href;}
function orderIdentity(payment) {
  const path = /^lojas\/([^/]+)\/pedidos\/([^/]+)$/.exec(payment.orderPath || '');
  // Older records can derive identity from their canonical path, never another store.
  if (!path || (payment.storeId != null && payment.storeId !== path[1]) ||
      (payment.orderId != null && payment.orderId !== path[2])) {
    throw paymentError('Pedido requer conciliação manual.');
  }
  return {storeId: path[1], orderId: path[2]};
}
class InfinitePayProvider {
  constructor({fetchImpl = fetch, logError = entry => logger.error('InfinitePay request failed', entry)} = {}) {
    this.fetch = fetchImpl;
    this.logError = logError;
  }
  async post(path, body,credentials) {
    let response;
    const record = details => {
      // Logging failures must not retry the request or expose upstream exceptions.
      try {this.logError(diagnostic({path, body, response, ...details}));} catch (_) { /* controlled error below */ }
    };
    try {
      response = await this.fetch(`https://api.checkout.infinitepay.io/${path}`, {method:'POST',redirect:'error',headers:{'Content-Type':'application/json',...(path==='links'&&credentials?.apiKey?{'X-Api-Key':credentials.apiKey}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
    } catch (error) {
      record({kind:'network_error',error});
      throw paymentError('A InfinitePay não respondeu. Consulte o pedido antes de tentar novamente.',path === 'links' ? 502 : 500);
    }
    if (!response.ok) {
      let sample;
      let error;
      try {sample = await readErrorBody(response);} catch (readError) {error = readError;}
      record({kind:'http_error',sample,error});
      throw Object.assign(paymentError('A InfinitePay não respondeu. Consulte o pedido antes de tentar novamente.',502),{providerStatus:response.status});
    }
    try {return await response.json();} catch (error) {
      record({kind:'invalid_response',error});
      throw paymentError('A InfinitePay não respondeu. Consulte o pedido antes de tentar novamente.',path === 'links' ? 502 : 500);
    }
  }
  create(payload,credentials) {return this.post('links', payload,credentials);}
  check(payload) {return this.post('payment_check',payload);}
}
function createPaymentService({db, admin, provider = new InfinitePayProvider(), now = Date.now,resolveCardFeeCredentials=createCardFeeCredentials({projectId:db.projectId}),
  mercadoPago=createMercadoPagoPayments({db,admin,now}),
  auditSignal = entry => logger.warn('Checkout payment signal held', entry)}) {
  const payments = db.collection('checkoutPayments');
  const timestamp = () => FieldValue.serverTimestamp();
  const checkProvider=createPaymentVerification({db,provider,now});
  let events;
  const getFinancialEvents=()=>events || (events=createFinancialEvents({db,admin,provider:{check:checkProvider},now,orderIdentity,verifyApproval:input=>reconcile(input)}));
  async function config(store, read = ref => ref.get()) {
    const selected = activeProvider((await read(selectionRef(db,store))).data());
    if (selected === MERCADOPAGO) return mercadoPago.config(store,read);
    if (selected !== INFINITEPAY) throw paymentError('Provedor online indisponível.',503);
    const snap = await read(db.doc(`lojas/${store}/configuracoesInternas/infinitepay`));
    const c = snap.data();
    if (c?.enabled !== true || !/^[a-zA-Z0-9_-]{2,80}$/.test(c.handle || '')) throw paymentError('Pagamento online ainda não habilitado nesta loja.',503);
    const redirect = new URL(c.redirectUrl);
    const webhook = new URL(c.webhookUrl);
    if (redirect.protocol !== 'https:' || webhook.protocol !== 'https:') throw paymentError('Configuração de pagamento inválida.',503);
    let card1xFeePolicySnapshot;
    try{card1xFeePolicySnapshot=card1xSnapshot(c,store,db.projectId);}catch{throw paymentError('A política de taxas desta loja exige configuração segura e compatível com o parcelamento vigente.',503);}
    return {paymentProvider:INFINITEPAY,handle:c.handle,redirectUrl:redirect.href,webhookUrl:webhook.href,sendCustomerData:c.sendCustomerData!==false,sendDeliveryAddress:c.sendDeliveryAddress!==false,
      ...(card1xFeePolicySnapshot?{card1xFeePolicySnapshot}:{})};
  }
  async function start(paymentId, ownerUid, checkoutProof=null) {
    const ref=payments.doc(paymentId);
    await expire(paymentId);
    const payment = await db.runTransaction(async tx=>{
      const snap=await tx.get(ref);const p=snap.data();
      if (!p || (p.ownerUid ? p.ownerUid !== ownerUid : !checkoutProof)) throw paymentError('Pedido não encontrado.',404);
      // Historical payments predate checkout selection. New records must carry
      // the server-established assurance; a Firebase token alone cannot upgrade it.
      if(p.checkoutIdentity) {
        const identity=p.checkoutIdentity;
        if(!['strong_auth','legacy_phone','guest'].includes(identity.mode) || !/^checkoutPayments\/_identity\/contexts\/[a-f0-9]{64}$/.test(identity.contextPath || '')) throw paymentError('Identifique novamente este checkout.',403);
        const context=(await tx.get(db.doc(identity.contextPath))).data();
        const strong=identity.mode==='strong_auth';
        const proofPath=typeof checkoutProof?.token==='string' && /^[a-f0-9]{64}$/.test(checkoutProof.token)
          ? 'checkoutPayments/_identity/contexts/'+crypto.createHash('sha256').update(checkoutProof.token).digest('hex') : null;
        if(!context || context.mode!==identity.mode || (strong ? !ownerUid || context.ownerUid!==ownerUid || context.customerId!==identity.customerId
          : p.ownerUid!=null || (identity.mode==='guest'
            ? identity.customerId!=null || context.legacyCustomerId!=null || context.customerId!=null || context.ownerUid!=null
            : context.legacyCustomerId!==identity.customerId) || proofPath!==identity.contextPath || checkoutProof.revision!==identity.revision) ||
          context.storeId!==p.storeId || context.revision!==identity.revision || context.expiresAt<=now()) throw paymentError('A identificação do checkout mudou. Selecione novamente como continuar.',403);
      } else if(!ownerUid) {
        throw paymentError('Pedido não encontrado.',404);
      }
      if(p.paymentProvider===MERCADOPAGO) {
        if (!isOrdersPayment(p)) throw paymentError('Pedido Mercado Pago histórico em conferência.',409);
        assertMercadoPagoAccess(p.checkoutIdentity?.mode);
        if (p.expiresAt.toMillis() <= now() && p.payment_status !== 'PAID') throw paymentError('A reserva deste pedido expirou.',409);
      } else if (!canUseInfinitePay(p)) throw paymentError('Provedor do pedido indisponível.',409);
      if(p.requiresReview || (p.payment_status !== 'PENDING' && p.payment_status !== 'PAID')) throw paymentError('Pedido aguardando conciliação. Consulte a loja antes de pagar.');
      if(p.paymentProvider===MERCADOPAGO) return {...p,checkoutUrl:hasCheckoutLink(p)?p.checkoutUrl:null};
      if(p.checkoutUrl || p.payment_status === 'PAID') return p;
      assertOnlinePaymentAccess(p.checkoutIdentity?.mode);
      if(p.linkState) throw paymentError('Pedido aguardando conciliação. Não refaça a compra; consulte a loja.');
      // Snapshot the subscription only when creating a new link. Existing URLs
      // retain their original provider configuration and are never recreated.
      const webhookEvents=[...PROVIDER_EVENT_NAMES];
      tx.update(ref,{linkState:'CREATING',webhookMode:'EVENTS',webhookEvents,updatedAt:timestamp()});
      return {...p,webhookEvents};
    });
    if(payment.checkoutUrl || payment.payment_status === 'PAID') {
      const mercadoPagoOrder=payment.paymentProvider===MERCADOPAGO;
      return {id:payment.orderId,payment_status:payment.payment_status,paymentId,
        checkoutUrl:mercadoPagoOrder && payment.payment_status==='PAID'?null:payment.checkoutUrl || null,
        ...(mercadoPagoOrder?{paymentProvider:MERCADOPAGO}:{})};
    }
    if(payment.paymentProvider===MERCADOPAGO) return mercadoPago.start(paymentId);
    let providerCalled=false;
    try {
      const fee=payment.card1xFeePolicySnapshot?await resolveCardFeeCredentials(payment.card1xFeePolicySnapshot,{storeId:payment.storeId,handle:payment.handle}):null;
      providerCalled=true;
      const data=await provider.create({handle:payment.handle,order_nsu:paymentId,
        items:[{quantity:1,price:payment.amount,description:`Pedido ${payment.orderId} - ${payment.storeId}`}],
        ...(payment.customer ? {customer:payment.customer} : {}), ...(payment.address ? {address:payment.address} : {}),
        redirect_url:payment.redirectUrl,webhook:{url:payment.webhookUrl,events:payment.webhookEvents},...(fee?{options:fee.options}:{})},fee?{apiKey:fee.apiKey}:undefined);
      const url=new URL(validateCheckoutUrl(data.url));
      await db.runTransaction(async tx => {
        const latest=(await tx.get(ref)).data();
        if(latest.payment_status!=='PENDING') throw paymentError('Reserva encerrada. Consulte a loja antes de pagar.');
        tx.update(ref,{checkoutUrl:url.href,linkState:'READY',updatedAt:timestamp(),...(fee?{card1xFeeApplied:{payer:payment.card1xFeePolicySnapshot.payer,assuredInstallments:fee.options.assured_installments,baselineAssuredInstallments:payment.card1xFeePolicySnapshot.baselineAssuredInstallments,appliedAt:timestamp()}}:{})});
      });
      return {id:payment.orderId,payment_status:'PENDING',checkoutUrl:url.href,paymentId};
    } catch(e) {
      if(!providerCalled){
        // No HTTP creation was attempted. A fixed credential can safely retry this same order.
        await db.runTransaction(async tx=>{const latest=(await tx.get(ref)).data();if(latest?.linkState==='CREATING'&&!latest.checkoutUrl&&latest.payment_status==='PENDING')tx.update(ref,{linkState:FieldValue.delete(),updatedAt:timestamp()});});
        throw paymentError('A configuração segura de taxas desta loja está pendente. Nenhuma cobrança foi iniciada.',503);
      }
      // Do not repeat an ambiguous creation: a checkout may already exist at the provider.
      await ref.update({linkState:'RECONCILIATION_REQUIRED',updatedAt:timestamp()});throw e;
    }
  }
  async function reconcile(input) {
    const signal=inspectPaymentSignal(input);
    if(signal.action==='FINANCIAL_EVENT')return getFinancialEvents().process(signal);
    if(signal.action!=='VERIFY_APPROVAL') {
      // Operational audit only: no raw body, IDs, PII, credentials or financial receipt.
      try {await auditSignal({outcome:signal.action==='HOLD'?'UNVERIFIED_PROVIDER_EVENT':'REJECTED_PAYMENT_SIGNAL',
        reason:signal.reason,eventHint:signal.eventHint,correlation:signal.correlation});}
      catch {throw paymentError('Não foi possível registrar a notificação.',503);}
      if(signal.action==='REJECT') throw paymentError('Notificação inválida.',400);
      return {ok:true,eventDisposition:'UNVERIFIED'};
    }
    const {orderNsu:id,transactionNsu,slug}=signal.references;
    const ref=payments.doc(id);const snap=await ref.get();const payment=snap.data();
    if(!canUseInfinitePay(payment)) throw paymentError('Pedido não encontrado.',404);
    const identity=orderIdentity(payment);
    const receiptRef=db.collection('checkoutReceipts').doc(crypto.createHash('sha256').update(`${payment.handle}:${transactionNsu}`).digest('hex'));
    const priorReceipt=await receiptRef.get();
    if(priorReceipt.exists && priorReceipt.data().paymentId===id && priorReceipt.data().orderPath===payment.orderPath &&
      payment.transactionNsu===transactionNsu && payment.slug===slug && payment.payment_status!=='PENDING') return {ok:true,payment_status:payment.payment_status,requiresReview:!!payment.requiresReview};
    // Webhook and browser parameters are hints only. Re-query the provider with stored merchant/order.
    const result=await checkProvider({handle:payment.handle,order_nsu:id,transaction_nsu:transactionNsu,slug});
    if(result?.success !== true || result?.paid !== true) throw paymentError('Pagamento ainda não confirmado.');
    const paidMatches=(()=>{try {assertPaid(result,payment.amount);return true;} catch {return false;}})();
    const orderRef=db.doc(payment.orderPath);
    const evidence={handle:payment.handle,orderPath:payment.orderPath,transactionNsu,
      slug,amount:Number.isSafeInteger(result.amount)?result.amount:null,
      paidAmount:Number.isSafeInteger(result.paid_amount)?result.paid_amount:null,
      captureMethod:typeof result.capture_method==='string'?result.capture_method:null};
    return db.runTransaction(async tx=>{
        const [latest,receipt,order]=await Promise.all([tx.get(ref),tx.get(receiptRef),tx.get(orderRef)]);
        const current=latest.data();
        if(!canUseInfinitePay(current) || current.handle!==payment.handle || current.amount!==payment.amount || current.orderPath!==payment.orderPath ||
          current.storeId!==payment.storeId || current.orderId!==payment.orderId || current.ownerUid!==payment.ownerUid) throw paymentError('Pedido requer conciliação manual.');
        if(receipt.exists && receipt.data().paymentId!==id) throw paymentError('Transação já associada a outro pedido.');
        if(receipt.exists) return {ok:true,payment_status:current.payment_status,requiresReview:!!current.requiresReview};
        const duplicate=current.payment_status==='PAID' && current.transactionNsu!==transactionNsu;
        const linkedOrder=order.exists &&
          (order.data().paymentId == null || order.data().paymentId === id) &&
          (order.data().lojaId == null || order.data().lojaId === identity.storeId) &&
          (order.data().storeId == null || order.data().storeId === identity.storeId) &&
          (order.data().ownerUid == null || order.data().ownerUid === current.ownerUid);
        const invalidOrder=!order.exists || !Number.isFinite(Number(order.data().total)) || Math.round(Number(order.data().total)*100)!==payment.amount;
        const reviewReason=!paidMatches?'PROVIDER_PAYMENT_MISMATCH':duplicate?'DUPLICATE_PROVIDER_TRANSACTION':
          !linkedOrder?'ORDER_PAYMENT_LINK_MISMATCH':invalidOrder?'ORDER_MISSING_OR_AMOUNT_CHANGED':
          current.payment_status==='REFUNDED'?'PAYMENT_ALREADY_REFUNDED':null;
        if(reviewReason) {
          tx.create(receiptRef,{paymentId:id,...evidence,outcome:'REVIEW',reason:reviewReason,createdAt:timestamp()});
          tx.update(ref,{requiresReview:true,reviewReason,linkState:'RECONCILIATION_REQUIRED',updatedAt:timestamp()});
          // Never mutate an order belonging to another payment, owner or store.
          if(linkedOrder) tx.update(orderRef,{requiresReview:true});
          return {ok:true,payment_status:current.payment_status,requiresReview:true};
        }
        if(current.payment_status==='PAID') return {ok:true,payment_status:'PAID',requiresReview:!!current.requiresReview};
        let held;
        try {held=await readReservation(tx,db,current);} catch {
          tx.create(receiptRef,{paymentId:id,...evidence,outcome:'REVIEW',reason:'RESERVATION_INCONSISTENT',createdAt:timestamp()});
          tx.update(ref,{requiresReview:true,reviewReason:'RESERVATION_INCONSISTENT',linkState:'RECONCILIATION_REQUIRED',updatedAt:timestamp()});
          tx.update(orderRef,{requiresReview:true});
          return {ok:true,payment_status:current.payment_status,requiresReview:true};
        }
        const requiresReview=!!current.requiresReview || !!order.data().requiresReview || order.data().order_status!=='PENDING' || current.payment_status!=='PENDING' ||
          !!(current.reservation && current.reservation.state!=='HELD') ||
          !!(current.expiresAt && current.expiresAt.toMillis()<=now());
        settleReservation(tx,db,admin,held,!requiresReview);
        tx.create(receiptRef,{paymentId:id,...evidence,outcome:requiresReview?'REVIEW':'CONFIRMED',createdAt:timestamp()});
        tx.update(ref,{payment_status:'PAID',requiresReview,transactionNsu,slug,captureMethod:result.capture_method,paidAt:timestamp(),
          ...(held ? {'reservation.state':requiresReview?'RELEASED':'CONSUMED'} : {})});
        tx.update(order.ref,{payment_status:'PAID',requiresReview,order_status:requiresReview?'CANCELLED':'CONFIRMED',status:requiresReview?'Pagamento em conferência':'Pendente',formaPagamento:result.capture_method==='pix'?'Pix online':'Cartão online',paymentMethod:result.capture_method==='pix'?'PIX':'CREDIT_CARD',paymentMethodSource:'provider/infinitepay',paymentMethodResolvedAt:timestamp(),paidAt:timestamp()});
        return {ok:true,payment_status:'PAID',requiresReview};
    });
  }
  async function status(id,uid,returnToken) {
    if(!/^[a-f0-9]{64}$/.test(id)) throw paymentError('Pedido inválido.',400);
    let p=(await payments.doc(id).get()).data();
    if(!p || !canReadPayment(p,uid,returnToken,now())) throw paymentError('Pedido não encontrado ou acesso expirado.',404);
    await expire(id);
    p=(await payments.doc(id).get()).data();
    const isMercadoPago=p.paymentProvider===MERCADOPAGO;
    const requiresReview=!!p.requiresReview || p.linkState==='RECONCILIATION_REQUIRED' || (isMercadoPago&&!isOrdersPayment(p));
    return {id:p.orderId,storeId:orderIdentity(p).storeId,payment_status:p.payment_status,
      checkoutUrl:uid && p.ownerUid===uid && p.payment_status==='PENDING' && !requiresReview &&
        (!isMercadoPago || hasCheckoutLink(p)) ? p.checkoutUrl || null : null,requiresReview,
      ...(p.paymentProvider===MERCADOPAGO?{paymentProvider:MERCADOPAGO,providerPaymentStatus:p.providerPaymentStatus || null}:{})};
  }
  async function expire(id) {
    return db.runTransaction(async tx => {
      const ref=payments.doc(id);const p=(await tx.get(ref)).data();
      if(!p || p.requiresReview || p.payment_status!=='PENDING' || p.reservation?.state!=='HELD' || !p.expiresAt || p.expiresAt.toMillis()>now()) return false;
      const order=await tx.get(db.doc(p.orderPath));
      if(!order.exists || order.data().order_status!=='PENDING') throw paymentError('Pedido requer conciliação manual.');
      const held=await readReservation(tx,db,p);
      settleReservation(tx,db,admin,held,false);
      tx.update(ref,{payment_status:'EXPIRED','reservation.state':'RELEASED',expiredAt:timestamp()});
      tx.update(order.ref,{payment_status:'EXPIRED',order_status:'CANCELLED',status:'Reserva expirada',expiredAt:timestamp()});
      return true;
    });
  }
  async function expireDue() {
    const query=payments.where('payment_status','==','PENDING').where('expiresAt','<=',admin.firestore.Timestamp.fromMillis(now())).orderBy('expiresAt').limit(100);
    const results=[];let cursor;
    // Advance past failures too, so one damaged reservation cannot block later pages.
    while(true) {
      const due=await (cursor?query.startAfter(cursor):query).get();
      if(due.empty) break;
      results.push(...await Promise.all(due.docs.map(async doc => {
        try {return {id:doc.id,expired:await expire(doc.id)};} catch {return {id:doc.id,error:true};}
      })));
      cursor=due.docs[due.docs.length-1];
      if(due.size<100) break;
    }
    return results;
  }
  async function syncOrderStatus(orderPath) {
    await db.runTransaction(async tx => {
      const ref=db.doc(orderPath);const order=(await tx.get(ref)).data();
      if(!order?.paymentId || order.payment_status!=='PAID' || order.requiresReview) return;
      const next=operationalState(order.status);
      if(!next || next===order.order_status) return;
      const paymentRef=payments.doc(order.paymentId);
      const payment=(await tx.get(paymentRef)).data();
      if(payment?.orderPath!==orderPath || payment.payment_status!=='PAID') throw paymentError('Pedido requer conciliação manual.');
      tx.update(ref,{order_status:next,...(next==='CANCELLED'?{requiresReview:true}:{})});
      // Cancelling a paid order is not proof of refund and does not release consumed stock.
      if(next==='CANCELLED') tx.update(paymentRef,{requiresReview:true,reviewReason:'PAID_ORDER_CANCELLED'});
    });
  }
  return {config,start,reconcile,status,expire,expireDue,syncOrderStatus,mercadoPago,get financialEvents(){return getFinancialEvents();}};
}
module.exports={InfinitePayProvider,createPaymentService,assertPaid,cents,paymentError,validateCheckoutUrl};
