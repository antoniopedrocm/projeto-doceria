function fakeId(prefix, n) {return prefix+String(n).padStart(26,'0');}
function orderFixture({reference,settings,n=1,status='created',detail='created',now=Date.now()}) {
  const id=fakeId('ORDTST',n);
  return {id,type:'online',processing_mode:'manual',external_reference:reference,total_amount:'10.00',
    total_paid_amount:status==='processed'?'10.00':'0.00',status,status_detail:detail,currency:'BRL',country_code:'BRA',
    user_id:settings.collectorId,integration_data:{application_id:settings.applicationId},last_updated_date:new Date(now).toISOString(),
    checkout_url:'https://www.mercadopago.com.br/checkout/v1/redirect?order_id='+id,
    transactions:{payments:status==='processed'? [{
      id:fakeId('PAY',n),amount:'10.00',paid_amount:'10.00',status:'processed',status_detail:detail,
      payment_method:{id:'pix',type:'bank_transfer'},
    }] : []}};
}
module.exports={fakeId,orderFixture};
