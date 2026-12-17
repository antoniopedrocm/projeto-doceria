const {FieldValue} = require('firebase-admin/firestore');
const {HttpsError} = require('firebase-functions/v2/https');
const {DEV_PROJECT, supportedStore, collectorRef, numericId} = require('./mercadopago-credentials');

const INFINITEPAY = 'infinitepay';
const MERCADOPAGO = 'mercadopago';
const selectionRef = (db, storeId) => db.doc('lojas/' + storeId + '/configuracoesInternas/onlinePayment');
const activeProvider = config => config?.provider ?? INFINITEPAY;

function canUseInfinitePay(payment) {
  return !!payment && (payment.paymentProvider == null || payment.paymentProvider === INFINITEPAY) &&
    typeof payment.handle === 'string' && /^[A-Za-z0-9_-]{2,80}$/.test(payment.handle) &&
    !payment.mercadoPago;
}

function createOnlinePaymentSettings({db, admin, authorization, mercadoPago}) {
  async function run(request, save) {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated','Entre novamente.');
    const storeId = request.data?.storeId;
    const supported = db.projectId === DEV_PROJECT && supportedStore(storeId);
    if (!save) {
      const snapshot = await db.runTransaction(async tx => {
        await authorization.authorizeTransaction(tx,uid,storeId);
        const current = (await tx.get(selectionRef(db,storeId))).data();
        return {provider:activeProvider(current),version:current?.version ?? 0};
      });
      if ((await admin.auth().getUser(uid)).disabled) throw new HttpsError('permission-denied','Usuário inativo.');
      const {state,environment,capabilities,verifiedAt} = await mercadoPago.readiness(storeId,true);
      return {...snapshot,state,environment,...(capabilities?{capabilities}:{}),verifiedAt:verifiedAt??null,supported};
    }
    const {provider, expectedVersion} = request.data;
    if (!supported || ![INFINITEPAY,MERCADOPAGO].includes(provider) ||
        !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
      throw new HttpsError('invalid-argument','Selecione um provedor válido para esta loja DEV.');
    }
    await authorization.authorizeCredential(request);
    const readiness = provider === MERCADOPAGO ? await mercadoPago.readiness(storeId,true) : null;
    if (readiness && (readiness.state !== 'READY' || !numericId(readiness.collectorId))) {
      throw new HttpsError('failed-precondition','A configuração de teste do Mercado Pago precisa ser verificada.');
    }
    return db.runTransaction(async tx => {
      const actor = await authorization.authorizeTransaction(tx,uid,storeId);
      const ref = selectionRef(db,storeId);
      const current = (await tx.get(ref)).data();
      const version = current?.version ?? 0;
      const previous = activeProvider(current);
      if (expectedVersion !== version) throw new HttpsError('aborted','A configuração mudou. Recarregue antes de salvar.');
      const timestamp = FieldValue.serverTimestamp();
      if (readiness) {
        const binding = collectorRef(db,String(readiness.collectorId));
        const assigned = await tx.get(binding);
        if (assigned.exists && assigned.get('storeId') !== storeId) {
          throw new HttpsError('failed-precondition','A conta recebedora já está vinculada a outra loja.');
        }
        if (!assigned.exists) tx.create(binding,{storeId,createdAt:timestamp});
      }
      if (provider === previous) return {provider,version};
      tx.set(ref,{provider,version:version+1,updatedAt:timestamp,updatedBy:actor});
      tx.create(db.collection('auditLogs').doc(),{action:'online_payment.provider.updated',source:'onlinePaymentProviderSave',
        storeId,paymentSettingsStoreId:storeId,actor,changes:[{field:'provider',before:previous,after:provider}],timestamp});
      return {provider,version:version+1};
    });
  }
  return {get:request=>run(request,false),save:request=>run(request,true)};
}

module.exports = {INFINITEPAY, MERCADOPAGO, selectionRef, activeProvider, canUseInfinitePay, createOnlinePaymentSettings};
