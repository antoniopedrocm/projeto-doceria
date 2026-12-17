import {apiBaseUrl} from './checkout-environment.js';
import {paymentStatusHeaders} from './checkout-payment-client.js?v=20261127-orders';
import {customerMenuDestination,resolvePublicMenuRoute,storeMenuUrl} from './store-links.mjs';
const status=document.getElementById('status');const button=document.getElementById('check');

const params=new URLSearchParams(window.location.search);
let saved={};try{saved=JSON.parse(sessionStorage.getItem('doceria-payment-pending') || '{}') || {};}catch{ /* Invalid cache grants no access. */ }
let last={};try{last=JSON.parse(sessionStorage.getItem('doceria-payment-last') || '{}') || {};}catch{ /* Reference only, never authority. */ }
const paymentId=params.get('order_nsu') || saved.paymentId || last.paymentId;
const returnLink=document.getElementById('return-menu');
if(returnLink)returnLink.href=customerMenuDestination(sessionStorage);
let credential=null;
try {credential=JSON.parse(sessionStorage.getItem('doceria-payment-return:'+paymentId) || 'null')?.token;} catch { /* A missing capability does not grant access. */ }
async function check() {
  button.disabled=true;

  try {
    if(!paymentId) throw new Error('Pedido não identificado. Consulte Minha Conta ou fale com a loja.');
    const query=async headers=>{
      const r=await fetch(`${apiBaseUrl}/checkout/payment-status`,{method:'POST',headers,body:JSON.stringify({
        paymentId,paymentReturnToken:credential,transaction_nsu:params.get('transaction_nsu'),slug:params.get('slug'),
      }),signal:AbortSignal.timeout(25000)});
      const data=await r.json();
      if(!r.ok) throw new Error(data.message || 'Não foi possível consultar.');
      return data;
    };
    const data=await query(await paymentStatusHeaders(!!credential));
    if(returnLink && data.paymentProvider==='mercadopago' && data.storeId) {
      const selected=new URL(returnLink.href);
      const menu=resolvePublicMenuRoute({pathname:selected.pathname,search:selected.search});
      if(menu.storeId!==data.storeId) returnLink.href=storeMenuUrl(data.storeId) || returnLink.href;
    }
    if(data.paymentProvider==='mercadopago' && data.providerPaymentStatus==='PARTIALLY_REFUNDED') status.textContent='Reembolso parcial verificado. Consulte a loja.';
    else if(data.payment_status==='CHARGED_BACK') status.textContent='Contestação registrada pelo provedor. Consulte a loja.';
    else if(data.requiresReview && data.payment_status!=='REFUNDED') status.textContent='Seu pagamento ou pedido precisa de conferência pela loja. Não refaça o pagamento.';
    else if(data.payment_status==='EXPIRED') status.textContent='A reserva expirou. Não pague o link antigo. Se já pagou, consulte novamente ou fale com a loja.';
    else if(data.payment_status==='PAID') {status.textContent='Pagamento confirmado! Seu pedido foi enviado à loja.';
      let current;try{current=JSON.parse(sessionStorage.getItem('doceria-payment-pending') || 'null');}catch{ /* Preserve a different or ambiguous attempt. */ }
      if(current?.paymentId===paymentId)sessionStorage.removeItem('doceria-payment-pending');button.hidden=true;}
    else if(data.payment_status==='REFUNDED') status.textContent='Estorno registrado e conciliado pela loja.';
    else if(data.payment_status==='CANCELLED') status.textContent='Pagamento cancelado. Não pague o link antigo.';
    else if(data.paymentProvider==='mercadopago' && data.providerPaymentStatus==='REJECTED') status.textContent='Pagamento não aprovado. Consulte a loja antes de fazer outra compra.';
    else if(data.paymentProvider==='mercadopago' && ['CANCELLED','EXPIRED'].includes(data.providerPaymentStatus)) status.textContent='O checkout deste pedido foi encerrado pelo Mercado Pago.';
    else if(data.paymentProvider==='mercadopago' && data.providerPaymentStatus==='IN_PROCESS') status.textContent='Pagamento em processamento. Consulte novamente em instantes.';
    else status.textContent='Aguardando confirmação do pagamento. Você pode consultar novamente em instantes.';
  } catch(e) {status.textContent=e.message;}
  finally {button.disabled=false;}
}
button.onclick=check;check();
