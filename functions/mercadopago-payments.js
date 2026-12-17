const {createHash,randomUUID} = require('node:crypto');
const {FieldValue} = require('firebase-admin/firestore');
const {readReservation,settleReservation} = require('./checkout-reservation');
const {DEV_PROJECT,supportedStore,secretVersion,collectorRef,createMercadoPagoCredentials} = require('./mercadopago-credentials');
const {PROVIDER,CREATION_WINDOW,MercadoPagoProvider,buildOrder,verifyWebhook,normalizeOrder,assertOrder,
  externalReference,moneyCents,paymentError,orderId,validateCheckoutUrl} = require('./mercadopago-provider');

const returnUrl = 'https://crmdoceria-9959e.web.app/payment-return.html';
const reversible = new Set(['PARTIALLY_REFUNDED','REFUNDED','DISPUTED','CHARGED_BACK','CHARGEBACK_REIMBURSED']);
const finalReversals = new Set(['REFUNDED','CHARGED_BACK']);
const barred = new Set(['REJECTED','CANCELLED','EXPIRED','UNRECOGNIZED',...reversible]);
const stamp = () => FieldValue.serverTimestamp();
const ORDER_REQUEST_BUDGET = 7000;

function assertAccess(mode) {
  if (mode !== 'strong_auth') {
    throw Object.assign(new Error('Entre em Minha Conta para pagar online pelo Mercado Pago ou escolha Combinar Pagamento.'),
      {code:'MP_STRONG_AUTH_REQUIRED',httpStatus:403});
  }
}

function isOrdersPayment(payment) {
  return payment?.paymentProvider===PROVIDER && payment.paymentEnvironment==='test' &&
    payment.mercadoPago?.contract==='orders' && supportedStore(payment.storeId);
}

function canonicalOrder(payment,order,id) {
  const {storeId}=payment;
  return isOrdersPayment(payment) && externalReference(id) && payment.orderId===id &&
    payment.orderPath==='lojas/'+storeId+'/pedidos/'+id && order?.lojaId===storeId &&
    order.paymentId===id && order.paymentProvider===PROVIDER && order.paymentEnvironment==='test' &&
    !!payment.ownerUid && order.ownerUid===payment.ownerUid && moneyCents(order.total)===payment.amount;
}

function hasCheckoutLink(payment) {
  return isOrdersPayment(payment) && orderId(payment.mercadoPago.orderId) && !barred.has(payment.providerPaymentStatus) &&
    typeof payment.checkoutUrl==='string';
}

function createMercadoPagoPayments({db,admin,now=Date.now,provider=new MercadoPagoProvider(),
  credentials=createMercadoPagoCredentials({projectId:db.projectId,now})}) {
  const payments=db.collection('checkoutPayments');

  async function readiness(storeId,verify=false) {
    if (db.projectId!==DEV_PROJECT || !supportedStore(storeId)) return {state:'UNAVAILABLE',environment:'test'};
    try {
      const config=await credentials.forNewPayment(storeId);
      if (!verify) return {state:'CREDENTIALS_PRESENT',environment:'test',verifiedAt:null};
      await provider.verifyAccount(config);
      const capabilities=await provider.capabilities(config);
      return {state:capabilities.pix || capabilities.cards?'READY':'INCOMPLETE',environment:'test',capabilities,
        verifiedAt:now(),collectorId:config.collectorId};
    } catch (error) {
      const state={MP_SECRET_MISSING:'NOT_CONFIGURED',MP_CONFIG_INCOMPLETE:'INCOMPLETE'}[error.code] || 'ERROR';
      return {state,environment:'test',verifiedAt:verify?now():null};
    }
  }

  async function config(storeId,read=ref=>ref.get()) {
    if (db.projectId!==DEV_PROJECT || !supportedStore(storeId)) throw paymentError('MP_UNAVAILABLE',503);
    const settings=await credentials.forNewPayment(storeId);
    const assigned=(await read(collectorRef(db,settings.collectorId))).data();
    if (assigned?.storeId!==storeId) throw paymentError('MP_ACCOUNT_MISMATCH',503);
    return {paymentProvider:PROVIDER,paymentEnvironment:'test',
      mercadoPago:{contract:'orders',version:settings.version,collectorId:settings.collectorId,applicationId:settings.applicationId}};
  }

  function matchesBinding(payment,storeId,settings) {
    return isOrdersPayment(payment) && payment.storeId===storeId &&
      payment.mercadoPago.collectorId===settings.collectorId && payment.mercadoPago.applicationId===settings.applicationId;
  }

  async function boundCredentials(payment,lookup=false) {
    if (!isOrdersPayment(payment) || !secretVersion(payment.mercadoPago.version)) throw paymentError('MP_CONFIG_INVALID',503);
    if (lookup) {
      const current=await credentials.read(payment.storeId).catch(()=>null);
      if (current && matchesBinding(payment,payment.storeId,current)) return current;
    }
    const settings=await credentials.read(payment.storeId,payment.mercadoPago.version);
    if (!matchesBinding(payment,payment.storeId,settings) || settings.version!==payment.mercadoPago.version) {
      throw paymentError('MP_ACCOUNT_MISMATCH',503);
    }
    return settings;
  }

  async function beginCreation(id) {
    const ref=payments.doc(id);
    let key;
    return db.runTransaction(async tx=>{
      const payment=(await tx.get(ref)).data();
      if (!isOrdersPayment(payment) || payment.payment_status!=='PENDING' || payment.requiresReview ||
          barred.has(payment.providerPaymentStatus) || payment.expiresAt.toMillis()<=now()) {
        throw paymentError('MP_ORDER_NOT_PAYABLE',409);
      }
      assertAccess(payment.checkoutIdentity?.mode);
      const order=(await tx.get(db.doc(payment.orderPath))).data();
      if (!canonicalOrder(payment,order,id)) throw paymentError('MP_INVALID_ORDER',409);
      const stored=payment.mercadoPago.attempt;
      if (payment.mercadoPago.orderId || stored?.searchOnly || stored?.deadline<=now()+ORDER_REQUEST_BUDGET) {
        return {payment,attempt:null};
      }
      if (stored?.lockedUntil>now()) throw paymentError('MP_CREATION_IN_PROGRESS',409);
      const startedAt=now();
      const deadline=Math.min(startedAt+CREATION_WINDOW,payment.expiresAt.toMillis()-27000);
      if (!stored && deadline<=startedAt+ORDER_REQUEST_BUDGET) throw paymentError('MP_ORDER_NOT_PAYABLE',409);
      const attempt={...(stored || {key:key ||= randomUUID(),startedAt,deadline,requestBody:JSON.stringify(buildOrder({
        id,payment,order,redirectUrl:returnUrl+'?order_nsu='+id,
        expirationSeconds:Math.floor((payment.expiresAt.toMillis()-deadline-ORDER_REQUEST_BUDGET)/1000),
      }))}),lockedUntil:startedAt+20000};
      tx.update(ref,{linkState:'CREATING','mercadoPago.attempt':attempt,'mercadoPago.reconcileDueAt':now()+120000,updatedAt:stamp()});
      return {payment,attempt};
    });
  }

  async function saveOrder(id,payment,remote,settings) {
    const providerOrderId=remote.id;
    assertOrder(remote,{reference:id,amount:payment.amount,settings});
    const checkoutUrl=remote.status==='created' && remote.checkout_url ? validateCheckoutUrl(remote.checkout_url,providerOrderId) : null;
    return db.runTransaction(async tx=>{
      const ref=payments.doc(id);
      const current=(await tx.get(ref)).data();
      if (!matchesBinding(current,payment.storeId,settings) || current.amount!==payment.amount ||
          (current.mercadoPago.orderId && current.mercadoPago.orderId!==providerOrderId) ||
          (!current.mercadoPago.orderId && !current.mercadoPago.attempt)) throw paymentError('MP_ORDER_MISMATCH',409);
      if (!current.mercadoPago.orderId || (!current.checkoutUrl && checkoutUrl)) {
        const link=checkoutUrl || current.checkoutUrl || null;
        tx.update(ref,{checkoutUrl:link,linkState:'READY','mercadoPago.orderId':providerOrderId,updatedAt:stamp()});
        return {...current,checkoutUrl:link,linkState:'READY',mercadoPago:{...current.mercadoPago,orderId:providerOrderId}};
      }
      return current;
    });
  }

  async function start(id) {
    const {payment,attempt}=await beginCreation(id);
    if (attempt) {
      try {
        const settings=await boundCredentials(payment);
        await provider.verifyAccount(settings);
        if (attempt.deadline<=now()+ORDER_REQUEST_BUDGET) throw paymentError('MP_ORDER_NOT_PAYABLE',409);
        const remote=await provider.create(JSON.parse(attempt.requestBody),settings,attempt.key);
        // A POST response binds identity and provides navigation only.
        if (remote?.status!=='created') throw paymentError('MP_CREATION_REQUIRES_LOOKUP',409);
        await saveOrder(id,payment,remote,settings);
      } catch (error) {
        await db.runTransaction(async tx=>{
          const ref=payments.doc(id);
          const current=(await tx.get(ref)).data();
          const saved=current?.mercadoPago?.attempt;
          if (!saved || current.mercadoPago.orderId || saved.key!==attempt.key || saved.lockedUntil!==attempt.lockedUntil) return;
          const providerStatus=error.providerStatus;
          const searchOnly=error.code==='MP_CREATION_REQUIRES_LOOKUP' ||
            (providerStatus>=400 && providerStatus<500 && ![423,429].includes(providerStatus));
          tx.update(ref,{linkState:'RECONCILIATION_REQUIRED','mercadoPago.attempt.searchOnly':searchOnly,
            'mercadoPago.attempt.lockedUntil':now()+Math.max(2000,error.retryAfterMs || 0),updatedAt:stamp()});
        });
        if (error.providerStatus!==409 && error.code!=='MP_CREATION_REQUIRES_LOOKUP') throw error;
        await reconcileOrder(id,payment.storeId);
      }
    } else {
      await reconcileOrder(id,payment.storeId);
    }
    const current=(await payments.doc(id).get()).data();
    if (current.payment_status==='PAID' && !current.requiresReview) {
      return {id,paymentId:id,paymentProvider:PROVIDER,payment_status:'PAID',checkoutUrl:null};
    }
    if (!hasCheckoutLink(current) || current.payment_status!=='PENDING' || current.requiresReview ||
        current.expiresAt.toMillis()<=now()) throw paymentError('MP_ORDER_NOT_PAYABLE',409);
    return {id,paymentId:id,paymentProvider:PROVIDER,payment_status:'PENDING',checkoutUrl:current.checkoutUrl};
  }

  async function applyOrder(id,payment,result,settings) {
    const {status,method,gross,refund,updatedAt,originalStatus,providerPaymentId,transactionIds,mismatch}=normalizeOrder(result);
    if (!Number.isFinite(updatedAt)) throw paymentError('MP_INVALID_RESPONSE',503);
    const ref=payments.doc(id);
    const orderRef=db.doc(payment.orderPath);
    const receiptRef=db.collection('checkoutReceipts').doc(createHash('sha256')
      .update(PROVIDER+':orders:'+settings.collectorId+':'+result.id).digest('hex'));
    const transactionRef=providerPaymentId && db.doc('checkoutPayments/_mercadopago/transactions/'+createHash('sha256')
      .update(settings.collectorId+':'+providerPaymentId).digest('hex'));
    return db.runTransaction(async tx=>{
      const [record,order,receipt,linked]=await Promise.all([
        tx.get(ref),tx.get(orderRef),tx.get(receiptRef),transactionRef?tx.get(transactionRef):null,
      ]);
      const current=record.data();
      if (!matchesBinding(current,payment.storeId,settings) || !canonicalOrder(current,order.data(),id) ||
          current.mercadoPago.orderId!==result.id || current.amount!==payment.amount ||
          (receipt.exists && receipt.get('paymentId')!==id)) throw paymentError('MP_ORDER_MISMATCH',409);

      const previous=receipt.data();
      const priorStatus=previous?.normalizedStatus;
      const sameEvidence=priorStatus===status && previous?.providerPaymentId===providerPaymentId &&
        previous?.refund===refund && JSON.stringify(previous?.transactionIds)===JSON.stringify(transactionIds) &&
        (!mismatch || previous?.reason===mismatch);
      if (previous && (previous.processedAt>updatedAt ||
          (previous.processedAt===updatedAt && sameEvidence) ||
          ((priorStatus==='PAID' || reversible.has(priorStatus)) && status!=='PAID' &&
            !reversible.has(status) && !mismatch) ||
          (finalReversals.has(priorStatus) && ['PAID','PARTIALLY_REFUNDED'].includes(status)))) {
        return {payment_status:current.payment_status,requiresReview:!!current.requiresReview};
      }
      const knownPaymentId=current.mercadoPago.paymentId;
      let reason=mismatch;
      if (!reason && ((knownPaymentId && providerPaymentId && knownPaymentId!==providerPaymentId) ||
          (linked?.exists && (linked.get('paymentId')!==id || linked.get('providerOrderId')!==result.id)))) {
        reason='MP_DUPLICATE_PROVIDER_PAYMENT';
      }
      if (!reason && status==='PAID' && !method) reason='MP_METHOD_REQUIRES_FISCAL_REVIEW';
      if (!reason && status==='UNRECOGNIZED') reason='MP_STATUS_UNRECOGNIZED';
      let verifiedReversal=!reason && reversible.has(status);
      if (verifiedReversal) reason='MP_'+status;
      const firstApproval=status==='PAID' && !knownPaymentId;
      let held;
      if (firstApproval && (!reason || reason==='MP_METHOD_REQUIRES_FISCAL_REVIEW')) {
        try {held=await readReservation(tx,db,current);}
        catch (error) {
          if (error.code!=null) throw error;
          reason='MP_RESERVATION_INCONSISTENT';
        }
        if (!reason && (!held || current.payment_status!=='PENDING' || order.get('order_status')!=='PENDING' ||
            current.expiresAt.toMillis()<=now() || current.requiresReview || order.get('requiresReview'))) {
          reason='MP_APPROVAL_REQUIRES_REVIEW';
        }
      }

      if (verifiedReversal && finalReversals.has(status) && current.reservation?.state==='HELD') {
        try {held=await readReservation(tx,db,current);}
        catch (error) {
          if (error.code!=null) throw error;
          verifiedReversal=false;
          reason='MP_RESERVATION_INCONSISTENT';
        }
      }
      const evidence={paymentId:id,orderPath:current.orderPath,storeId:current.storeId,paymentProvider:PROVIDER,
        providerOrderId:result.id,providerPaymentId,transactionIds,originalStatus,normalizedStatus:status,gross,refund,method,
        outcome:reason?'REVIEW':status==='PAID'?'CONFIRMED':'OBSERVED',reason,processedAt:updatedAt,updatedAt:stamp()};
      const eventId=createHash('sha256').update(JSON.stringify([updatedAt,status,gross,refund,transactionIds,reason])).digest('hex');
      tx.set(receiptRef,evidence,{merge:true});
      tx.set(receiptRef.collection('events').doc(eventId),{...evidence,createdAt:stamp()});
      const providerFields={providerPaymentStatus:status};
      if (transactionRef && !linked.exists && (verifiedReversal ||
          (status==='PAID' && (!reason || ['MP_APPROVAL_REQUIRES_REVIEW','MP_METHOD_REQUIRES_FISCAL_REVIEW'].includes(reason))))) {
        tx.create(transactionRef,{paymentId:id,providerOrderId:result.id,storeId:current.storeId,createdAt:stamp()});
      }
      if (firstApproval && (!reason || ['MP_APPROVAL_REQUIRES_REVIEW','MP_METHOD_REQUIRES_FISCAL_REVIEW'].includes(reason))) {
        settleReservation(tx,db,admin,held,!reason);
        const requiresReview=!!reason;
        tx.update(ref,{...providerFields,payment_status:'PAID','mercadoPago.paymentId':providerPaymentId,
          ...(held?{'reservation.state':requiresReview?'RELEASED':'CONSUMED'}:{}),requiresReview,reviewReason:reason,paidAt:stamp()});
        tx.update(orderRef,{...providerFields,payment_status:'PAID',requiresReview,paidAt:stamp(),
          order_status:requiresReview?'CANCELLED':'CONFIRMED',status:requiresReview?'Pagamento em conferência':'Pendente',
          paymentMethod:method,paymentMethodSource:'provider/mercadopago',paymentMethodResolvedAt:stamp(),
          formaPagamento:method==='PIX'?'Pix online':method?'Cartão online':'Mercado Pago'});
        return {payment_status:'PAID',requiresReview};
      }
      if (reason) {
        const patch={...providerFields,requiresReview:true,
          ...(verifiedReversal && finalReversals.has(status)?{payment_status:status}:{})};
        if (held && verifiedReversal) settleReservation(tx,db,admin,held,false);
        tx.update(ref,{...patch,reviewReason:reason,updatedAt:stamp(),...(held && verifiedReversal?{'reservation.state':'RELEASED'}:{})});
        tx.update(orderRef,{...patch,...(held && verifiedReversal && order.get('order_status')==='PENDING'?
          {order_status:'CANCELLED',status:'Pagamento em conferência'}:{})});
        return {payment_status:patch.payment_status || current.payment_status,requiresReview:true};
      }
      tx.update(ref,{...providerFields,updatedAt:stamp()});
      tx.update(orderRef,providerFields);
      return {payment_status:current.payment_status,requiresReview:!!current.requiresReview};
    });
  }

  async function webhook({storeId,id,topic,body,signature,requestId}) {
    if (db.projectId!==DEV_PROJECT || !supportedStore(storeId) ||
        topic!=='order' || !orderId(id) || body?.type!==topic || body?.data?.id!==id || body.live_mode!==false) {
      throw paymentError('MP_INVALID_WEBHOOK',400);
    }
    if (!signature || !requestId) throw paymentError('MP_INVALID_SIGNATURE',401);
    const settings=await credentials.read(storeId);
    if (!verifyWebhook({signature,requestId,id,secret:settings.webhookSecret,now:now()}) ||
        String(body.application_id)!==settings.applicationId || String(body.user_id)!==settings.collectorId) {
      throw paymentError('MP_INVALID_SIGNATURE',401);
    }
    const remote=await provider.getOrder(id,settings);
    const reference=remote?.external_reference;
    if (!externalReference(reference)) throw paymentError('MP_INVALID_ID',400);
    const payment=(await payments.doc(reference).get()).data();
    if (!matchesBinding(payment,storeId,settings)) throw paymentError('MP_ORDER_NOT_FOUND',404);
    assertOrder(remote,{id,reference,amount:payment.amount,settings});
    const bound=await saveOrder(reference,payment,remote,settings);
    return applyOrder(reference,bound,remote,settings);
  }

  async function reconcileOrder(id,storeId) {
    if (!externalReference(id)) throw paymentError('MP_INVALID_ID',400);
    const ref=payments.doc(id);
    const payment=await db.runTransaction(async tx=>{
      const current=(await tx.get(ref)).data();
      if (!isOrdersPayment(current) || current.storeId!==storeId) throw paymentError('MP_ORDER_NOT_FOUND',404);
      if (current.mercadoPago.nextCheckAt>now() || (!current.mercadoPago.orderId && !current.mercadoPago.attempt)) return null;
      tx.update(ref,{'mercadoPago.nextCheckAt':now()+30000});
      return current;
    });
    if (payment) {
      const settings=await boundCredentials(payment,true);
      const mp=payment.mercadoPago;
      const remote=mp.orderId ? await provider.getOrder(mp.orderId,settings) :
        await provider.findOrder(id,mp.attempt.startedAt,settings,now());
      if (remote) {
        assertOrder(remote,{id:mp.orderId,reference:id,amount:payment.amount,settings});
        const bound=await saveOrder(id,payment,remote,settings);
        await applyOrder(id,bound,remote,settings);
      }
    }
    const current=(await ref.get()).data();
    return {paymentProvider:PROVIDER,payment_status:current.payment_status,providerPaymentStatus:current.providerPaymentStatus || null,
      providerOrderId:current.mercadoPago.orderId || null,providerPaymentId:current.mercadoPago.paymentId || null,
      requiresReview:!!current.requiresReview || current.linkState==='RECONCILIATION_REQUIRED',reviewReason:current.reviewReason || null};
  }

  async function reconcileDue() {
    if (db.projectId!==DEV_PROJECT) return {checked:0,failed:0};
    const due=await payments.where('mercadoPago.reconcileDueAt','<=',now()).orderBy('mercadoPago.reconcileDueAt').limit(12).get();
    let failed=0;
    async function process(doc) {
      const payment=doc.data();
      const deadline=payment.expiresAt.toMillis()+48*60*60*1000;
      let state=payment.payment_status;
      let errors=0;
      const monitor=isOrdersPayment(payment) && deadline>now() && ['PENDING','EXPIRED','PAID'].includes(state);
      if (monitor) {
        try {state=(await reconcileOrder(doc.id,payment.storeId)).payment_status;}
        catch {failed++;errors=Math.min(6,(payment.mercadoPago.checkFailures||0)+1);}
      }
      const interval=errors?Math.min(3600000,120000*2**errors):state==='PENDING'?300000:3600000;
      const next=monitor && ['PENDING','EXPIRED','PAID'].includes(state) ? now()+interval : FieldValue.delete();
      await doc.ref.update({'mercadoPago.reconcileDueAt':next,'mercadoPago.checkFailures':errors});
    }
    for (let offset=0;offset<due.docs.length;offset+=3) {
      const results=await Promise.allSettled(due.docs.slice(offset,offset+3).map(process));
      failed+=results.filter(result=>result.status==='rejected').length;
    }
    return {checked:due.size,failed};
  }

  return {config,readiness,start,webhook,reconcileOrder,reconcileDue};
}

module.exports={createMercadoPagoPayments,assertAccess,isOrdersPayment,hasCheckoutLink};
