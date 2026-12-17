// Claim the online order once before an external FCM send. An ambiguous send is
// left for manual review instead of risking a duplicate customer-facing alert.
const {FieldValue} = require('firebase-admin/firestore');
async function claimOnlineOrderNotification({db,admin,orderRef,paymentId,orderRevisionRef,terminalPendingCount}) {
  const attemptRef=db.collection('checkoutNotificationAttempts').doc(paymentId);
  const paymentRef=db.collection('checkoutPayments').doc(paymentId);
  if (orderRevisionRef && (!/^lojas\/[^/]+\/pedidos\/[^/]+$/.test(orderRef.path) ||
      orderRevisionRef.path !== orderRef.path.replace(/\/pedidos\/[^/]+$/, '/configuracoesInternas/orderTerminal'))) {
    throw new Error('Terminal reference does not belong to the order store.');
  }
  return db.runTransaction(async tx=>{
    const [order, payment, attempt]=await Promise.all([tx.get(orderRef),tx.get(paymentRef),tx.get(attemptRef)]);
    const o=order.data(),p=payment.data();
    if(attempt.exists || !o || !p || p.orderPath!==orderRef.path || o.paymentId!==paymentId ||
      o.payment_status!=='PAID' || p.payment_status!=='PAID' || o.requiresReview || p.requiresReview ||
      o.order_status!=='CONFIRMED') return false;
    let terminalUnderClaim;
    if (orderRevisionRef) {
      if (!terminalPendingCount) throw new Error('Terminal count required in claim transaction.');
      const [signal, pending] = await Promise.all([tx.get(orderRevisionRef), tx.get(terminalPendingCount)]);
      const current = Number(signal.data()?.revision ?? 0);
      const pendingCount = Number(pending.data()?.count);
      if (!Number.isSafeInteger(pendingCount) || pendingCount < 0) throw new Error('Invalid terminal pending count.');
      if (!Number.isSafeInteger(current) || current < 0 || current >= Number.MAX_SAFE_INTEGER) {
        throw new Error('Invalid order terminal revision.');
      }
      terminalUnderClaim = {orderRevision:current+1,pendingCount};
      tx.set(orderRevisionRef,{revision:terminalUnderClaim.orderRevision,asOf:FieldValue.serverTimestamp(),updatedByEventId:paymentId},{merge:true});
    }
    tx.create(attemptRef,{orderPath:orderRef.path,state:'ATTEMPTED',createdAt:FieldValue.serverTimestamp()});
    return terminalUnderClaim ?? true;
  });
}
module.exports={claimOnlineOrderNotification};
