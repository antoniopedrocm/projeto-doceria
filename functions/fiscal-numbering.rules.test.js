const {before, after, test} = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const {initializeTestEnvironment, assertFails, assertSucceeds} = require('@firebase/rules-unit-testing');
const {doc, getDoc, setDoc, updateDoc, deleteDoc, collection, getDocs} = require('firebase/firestore');
let env;
before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Use Firestore emulator only.');
  env = await initializeTestEnvironment({projectId: 'demo-fiscal-flow', firestore: {rules: fs.readFileSync(path.join(__dirname, '../firestore.rules'), 'utf8')}});
  await env.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    for (const [uid, profile] of Object.entries({owner: {role:'dono'}, manager:{role:'gerente',lojaId:'rules-a',lojaIds:['rules-a']}, accountant:{role:'contador',lojaId:'rules-a',lojaIds:['rules-a'],permissions:{'nota-fiscal':true}}})) await setDoc(doc(db,'users',uid),profile);
    await setDoc(doc(db,'users','attendant'),{role:'atendente',lojaId:'rules-a'});
    await setDoc(doc(db,'auditLogs','legacy'),{lojaId:'rules-a',modulo:'nota-fiscal'});
    await setDoc(doc(db,'auditLogs','other'),{storeId:'rules-b',source:'fiscalResolveOrderPaymentMethod',action:'ORDER_PAYMENT_METHOD_RESOLVED'});
    await setDoc(doc(db,'auditLogs','conflicting'),{storeId:'rules-a',lojaId:'rules-b',modulo:'nota-fiscal'});
    await setDoc(doc(db,'auditLogs','payment'),{storeId:'rules-a',paymentSettingsStoreId:'rules-a'});
    await setDoc(doc(db,'auditLogs','other-module'),{storeId:'rules-a',action:'CRM_CLIENT_PROFILE_UPDATED'});
    await setDoc(doc(db,'auditLogs','unscoped'),{modulo:'nota-fiscal'});
    for (const store of ['rules-a','rules-b']) {
      await setDoc(doc(db,'lojas',store,'invoices','existing'),{status:'authorized',number:10,model:55});
      await setDoc(doc(db,'lojas',store,'fiscalInutilizations','existing'),{status:'inutilized',start:11,end:11});
    }
  });
});
after(async () => {if (env) await env.cleanup();});
test('eventos de auditoria são gravados pelo backend e lidos individualmente por escopo fiscal', async () => {
  for (const uid of [null,'customer','attendant','owner','manager','accountant']) {
    const db=(uid ? env.authenticatedContext(uid) : env.unauthenticatedContext()).firestore();
    const legacy=doc(db,'auditLogs','legacy');
    const canRead=['owner','manager','accountant'].includes(uid);
    await (canRead ? assertSucceeds : assertFails)(getDoc(legacy));
    await (uid === 'owner' ? assertSucceeds : assertFails)(getDoc(doc(db,'auditLogs','other')));
    for (const id of ['conflicting','payment','other-module','unscoped']) await assertFails(getDoc(doc(db,'auditLogs',id)));
    await assertFails(getDocs(collection(db,'auditLogs')));
    await assertFails(setDoc(doc(db,'auditLogs','forged'),{lojaId:'rules-a'}));
    await assertFails(updateDoc(legacy,{modulo:'other',lojaId:'rules-b'}));
    await assertFails(deleteDoc(legacy));
  }
});
test('counters, reservations and authoritative manual audit cannot be read or written by browsers', async () => {
  for (const uid of ['owner','manager','accountant',null]) {
    const db=(uid ? env.authenticatedContext(uid) : env.unauthenticatedContext()).firestore();
    for (const parts of [['fiscalCounters','homologation_55_1'],['fiscalCounters','homologation_55_1','manualChanges','change'],['fiscalNumberBlocks','homologation_55_1_10']]) {
      const ref=doc(db,'lojas','rules-a',...parts);
      await assertFails(getDoc(ref)); await assertFails(setDoc(ref,{nextNumber:1})); await assertFails(deleteDoc(ref));
    }
  }
});
test('historical invoices and inutilizations stay immutable; store scoped history remains readable', async () => {
  for (const uid of ['owner','manager','accountant']) {
    const db=env.authenticatedContext(uid).firestore();
    for (const name of ['invoices','fiscalInutilizations']) {
      const ref=doc(db,'lojas','rules-a',name,'existing');
      await assertSucceeds(getDoc(ref)); await assertSucceeds(getDocs(collection(db,'lojas','rules-a',name)));
      await assertFails(updateDoc(ref,{status:'draft'})); await assertFails(deleteDoc(ref));
      await assertFails(setDoc(doc(db,'lojas','rules-a',name,'forged'),{status:'authorized'}));
      if(uid !== 'owner') await assertFails(getDoc(doc(db,'lojas','rules-b',name,'existing')));
    }
  }
  await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(),'lojas','rules-a','invoices','existing')));
});
