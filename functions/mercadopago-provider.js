/* global BigInt */
const {createHmac, timingSafeEqual} = require('node:crypto');

const PROVIDER = 'mercadopago';
const CURRENCY = 'BRL';
const CHECKOUT_HOST = 'www.mercadopago.com.br';
const CREATION_WINDOW = 60 * 1000;
const orderId = value => typeof value === 'string' && /^ORDTST[0-9A-HJKMNP-TV-Z]{26}$/.test(value);
const transactionId = value => typeof value === 'string' && /^PAY(?:TST)?[0-9A-HJKMNP-TV-Z]{26}$/.test(value);
const externalReference = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const idempotencyKey = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){2}[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const paymentError = (code, httpStatus = 502) =>
  Object.assign(new Error('Não foi possível consultar ou iniciar o pagamento no Mercado Pago.'), {code, httpStatus});
const moneyCents = value => {
  if (!['number','string'].includes(typeof value) || !/^\d{1,12}(\.\d{1,2})?$/.test(String(value))) return null;
  const cents = Math.round(Number(value) * 100);
  return Number.isSafeInteger(cents) ? cents : null;
};
const decimal = cents => (cents/100).toFixed(2);

function validateCheckoutUrl(value, id) {
  let url;
  try {url = new URL(value);} catch {throw paymentError('MP_INVALID_URL');}
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hostname !== CHECKOUT_HOST ||
      url.pathname !== '/checkout/v1/redirect' || url.searchParams.getAll('order_id').length !== 1 ||
      !orderId(id) || url.searchParams.get('order_id') !== id) throw paymentError('MP_INVALID_URL');
  return url.href;
}

function checkoutItems(order, expected) {
  if (!Array.isArray(order.itens) || !Number.isSafeInteger(expected) || expected <= 0) throw paymentError('MP_INVALID_ORDER',409);
  let subtotal = 0;
  const products = order.itens.map(item => {
    const unit = moneyCents(item.preco);
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || unit === null || !Number.isSafeInteger(unit*item.quantity)) {
      throw paymentError('MP_INVALID_ORDER',409);
    }
    subtotal += unit*item.quantity;
    return {title:String(item.nome || 'Produto').slice(0,120),unit,quantity:item.quantity};
  });
  const discount = moneyCents(order.desconto);
  const freight = moneyCents(order.valorFrete ?? 0);
  if (discount === null || freight === null || subtotal !== moneyCents(order.subtotal) || discount > subtotal ||
      subtotal - discount + freight !== expected) throw paymentError('MP_INVALID_ORDER',409);
  const items = [];
  let grossAssigned = 0;
  let discountAssigned = 0;
  for (const {title,unit,quantity} of products) {
    grossAssigned += unit*quantity;
    const cumulativeDiscount = subtotal ? Number(BigInt(grossAssigned)*BigInt(discount)/BigInt(subtotal)) : 0;
    const net = unit*quantity - (cumulativeDiscount-discountAssigned);
    discountAssigned = cumulativeDiscount;
    const base = Math.floor(net/quantity);
    const remainder = net%quantity;
    for (const [amount,count] of [[base,quantity-remainder],[base+1,remainder]]) {
      if (amount > 0 && count > 0) items.push({title,quantity:count,unit_price:decimal(amount)});
    }
  }
  if (freight > 0) items.push({title:'Frete',quantity:1,unit_price:decimal(freight)});
  return items;
}

function buildOrder({id,payment,order,redirectUrl,expirationSeconds}) {
  if (!Number.isSafeInteger(expirationSeconds) || expirationSeconds<10) throw paymentError('MP_ORDER_NOT_PAYABLE',409);
  return {
    type:'online',processing_mode:'manual',capture_mode:'automatic_async',
    total_amount:decimal(payment.amount),external_reference:id,
    expiration_time:'PT'+expirationSeconds+'S',items:checkoutItems(order,payment.amount),
    config:{
      online:{success_url:redirectUrl,failure_url:redirectUrl,pending_url:redirectUrl,auto_return:'approved'},
      payment_method:{not_allowed_types:['ticket','atm','prepaid_card','account_money','wallet']},
    },
  };
}

function verifyWebhook({signature,requestId,id,secret,now=Date.now()}) {
  if (!orderId(id) || typeof requestId !== 'string' || !/^[\w-]{1,150}$/.test(requestId) ||
      typeof signature !== 'string' || signature.length > 200) return false;
  const entries = signature.split(',').map(value => value.trim().split('='));
  if (entries.length !== 2 || entries.some(entry => entry.length !== 2)) return false;
  const {ts,v1} = Object.fromEntries(entries);
  if (!/^(?:\d{10}|\d{13})$/.test(ts || '') || !/^[a-f\d]{64}$/i.test(v1 || '')) return false;
  const millis = Number(ts)*(ts.length===10?1000:1);
  if (Math.abs(now-millis)>15*60*1000) return false;
  const template = 'id:'+id.toLowerCase()+';request-id:'+requestId+';ts:'+ts+';';
  return timingSafeEqual(createHmac('sha256',secret).update(template).digest(),Buffer.from(v1,'hex'));
}

const orderState = Object.freeze({
  created:'PENDING',processing:'IN_PROCESS',action_required:'IN_PROCESS',
  failed:'REJECTED',canceled:'CANCELLED',expired:'EXPIRED',refunded:'REFUNDED',
  charged_back:'CHARGED_BACK',in_mediation:'DISPUTED',
});
const paymentsList = (result, key) => {
  const list = result.transactions?.[key];
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > 40 || list.some(entry=>!entry || typeof entry!=='object')) {
    throw paymentError('MP_INVALID_RESPONSE',503);
  }
  return list;
};

function normalizeOrder(result) {
  const payments = paymentsList(result,'payments');
  if (payments.some(payment=>!transactionId(payment.id)) || new Set(payments.map(payment=>payment.id)).size!==payments.length) {
    throw paymentError('MP_INVALID_RESPONSE',503);
  }
  const chargebacks = paymentsList(result,'chargebacks');
  const refunds = paymentsList(result,'refunds').filter(refund=>refund.status==='processed');
  if (refunds.some(refund=>typeof refund.id!=='string' || !/^REF[0-9A-HJKMNP-TV-Z]{26}$/.test(refund.id)) ||
      new Set(refunds.map(refund=>refund.id)).size!==refunds.length) throw paymentError('MP_INVALID_RESPONSE',503);
  const credited = payments.filter(payment=>payment.status==='processed' &&
    ['accredited','partially_refunded'].includes(payment.status_detail));
  const settled = payments.filter(payment=>credited.includes(payment) || payment.status==='refunded' || payment.status==='charged_back');
  const primary = settled.length===1 ? settled[0] : null;
  const states = Object.hasOwn(orderState,result.status) ? orderState[result.status] : 'UNRECOGNIZED';
  let status = states;
  if (result.status==='processed' && result.status_detail==='accredited') status='PAID';
  if (result.status==='processed' && result.status_detail==='partially_refunded') status='PARTIALLY_REFUNDED';
  if (result.status==='action_required' && result.status_detail==='waiting_payment') status='PENDING';
  if (result.status==='charged_back' || chargebacks.length) {
    const hasState = state => result.status_detail===state || chargebacks.some(entry=>entry.status===state);
    status=hasState('settled')?'CHARGED_BACK':hasState('reimbursed')?'CHARGEBACK_REIMBURSED':'DISPUTED';
  }
  const methodType = primary?.payment_method?.type;
  const method = methodType==='bank_transfer' && primary.payment_method.id==='pix' ? 'PIX' :
    methodType==='credit_card'?'CREDIT_CARD':methodType==='debit_card'?'DEBIT_CARD':null;
  const gross = moneyCents(result.total_amount);
  const refund = refunds.reduce((sum,entry)=> {
    const amount=moneyCents(entry.amount);
    return sum===null || amount===null || !primary || entry.transaction_id!==primary.id ? null : sum+amount;
  },0);
  let mismatch = null;
  if (settled.length>1) mismatch='MP_MULTIPLE_SETTLED_TRANSACTIONS';
  else if (status==='PAID' && (credited.length!==1 || !primary || primary.status_detail!=='accredited' ||
      moneyCents(primary.amount)!==gross || moneyCents(primary.paid_amount)!==gross ||
      moneyCents(result.total_paid_amount)!==gross || refund!==0 || chargebacks.length)) mismatch='MP_SETTLEMENT_MISMATCH';
  else if (['PARTIALLY_REFUNDED','REFUNDED'].includes(status) && (!primary || moneyCents(primary.amount)!==gross ||
      refund===null || (status==='PARTIALLY_REFUNDED' ?
        refund<=0 || refund>=gross || primary.status!=='processed' || primary.status_detail!=='partially_refunded' :
        refund!==gross || primary.status!=='refunded' || primary.status_detail!=='refunded'))) {
    mismatch='MP_REFUND_REQUIRES_REVIEW';
  } else if ((chargebacks.length || result.status==='charged_back') && (!primary || moneyCents(primary.amount)!==gross ||
      !chargebacks.length || chargebacks.some(entry=>entry.transaction_id!==primary.id))) mismatch='MP_DISPUTE_REQUIRES_REVIEW';
  else if (status==='CHARGED_BACK' && (result.status!=='charged_back' || result.status_detail!=='settled' ||
      primary?.status!=='charged_back' || primary.status_detail!=='settled' ||
      chargebacks.some(entry=>entry.status!=='settled'))) mismatch='MP_DISPUTE_REQUIRES_REVIEW';
  else if (credited.length && !['PAID','PARTIALLY_REFUNDED','REFUNDED','DISPUTED','CHARGED_BACK','CHARGEBACK_REIMBURSED'].includes(status)) {
    mismatch='MP_SETTLEMENT_MISMATCH';
  }
  const originalStatus=typeof result.status==='string' && /^[a-z_]{1,40}$/.test(result.status)?result.status:'unrecognized';
  return {status,method,gross,refund,originalStatus,updatedAt:Date.parse(result.last_updated_date),
    providerPaymentId:primary?.id || null,transactionIds:payments.map(payment=>payment.id),mismatch};
}

function assertOrder(result,{id,reference,amount,settings}) {
  if (!orderId(result?.id) || (id && id!==result.id) || result.type!=='online' || result.processing_mode!=='manual' ||
      result.external_reference!==reference || result.currency!==CURRENCY || result.country_code!=='BRA' ||
      String(result.user_id)!==settings.collectorId || String(result.integration_data?.application_id)!==settings.applicationId ||
      (amount!=null && moneyCents(result.total_amount)!==amount)) throw paymentError('MP_ORDER_MISMATCH',409);
}

class MercadoPagoProvider {
  constructor({fetchImpl=fetch}={}) {this.fetch=fetchImpl;}

  async request(path,settings,body,key) {
    let response;
    try {
      response=await this.fetch('https://api.mercadopago.com'+path,{
        method:body?'POST':'GET',headers:{Authorization:'Bearer '+settings.accessToken,
          ...(body?{'Content-Type':'application/json','X-Idempotency-Key':key}:{})},
        redirect:'error',signal:AbortSignal.timeout(7000),...(body?{body:JSON.stringify(body)}:{}),
      });
    } catch {throw paymentError('MP_API_UNAVAILABLE',503);}
    if (!response.ok) {
      const status=response.status;
      const retryAfter=response.headers?.get('Retry-After');
      throw Object.assign(paymentError(status===404?'MP_NOT_FOUND':'MP_API_ERROR',status===404?404:503),{
        providerStatus:status,retryAfterMs:/^\d{1,6}$/.test(retryAfter || '')?Number(retryAfter)*1000:0,
      });
    }
    try {return await response.json();} catch {throw paymentError('MP_INVALID_RESPONSE');}
  }

  async verifyAccount(settings) {
    const user=await this.request('/users/me',settings);
    if (String(user?.id)!==settings.collectorId || user.site_id!=='MLB' || !Array.isArray(user.tags) ||
        !user.tags.includes('test_user')) throw paymentError('MP_TEST_ACCOUNT_REQUIRED',503);
  }

  async capabilities(settings) {
    const methods=await this.request('/v1/payment_methods',settings);
    if (!Array.isArray(methods)) throw paymentError('MP_INVALID_RESPONSE',503);
    return {
      pix:methods.some(method=>method?.status==='active' && method.id==='pix'),
      cards:methods.some(method=>method?.status==='active' && ['credit_card','debit_card'].includes(method.payment_type_id)),
    };
  }

  async create(payload,settings,key) {
    if (!idempotencyKey(key)) throw paymentError('MP_INVALID_IDEMPOTENCY_KEY',409);
    return this.request('/v1/orders',settings,payload,key);
  }

  getOrder(id,settings) {
    if (!orderId(id)) throw paymentError('MP_INVALID_ID',400);
    return this.request('/v1/orders/'+id,settings);
  }

  async findOrder(reference,attemptStartedAt,settings,now=Date.now()) {
    const query=new URLSearchParams({external_reference:reference,limit:'2',
      begin_date:new Date(attemptStartedAt-60000).toISOString(),
      end_date:new Date(Math.min(now,attemptStartedAt+CREATION_WINDOW+60000)).toISOString()});
    const result=await this.request('/v1/orders?'+query,settings);
    if (!Array.isArray(result?.data)) throw paymentError('MP_INVALID_RESPONSE');
    if (result.data.length>1 || Number(result.paging?.total)>1) throw paymentError('MP_MULTIPLE_ORDERS',409);
    if (!result.data.length) return null;
    const [match]=result.data;
    if (!orderId(match?.id) || match.external_reference!==reference) throw paymentError('MP_ORDER_MISMATCH',409);
    const full=await this.getOrder(match.id,settings);
    assertOrder(full,{id:match.id,reference,settings});
    // The lookup may omit the checkout link. Preserve the one in search only
    // if it identifies this same test order, otherwise leave it for review.
    return {...full,checkout_url:full.checkout_url || match.checkout_url};
  }
}

module.exports={PROVIDER,CURRENCY,CREATION_WINDOW,MercadoPagoProvider,buildOrder,verifyWebhook,normalizeOrder,assertOrder,
  externalReference,moneyCents,paymentError,orderId,idempotencyKey,validateCheckoutUrl};
