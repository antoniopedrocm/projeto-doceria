const {before, after, test} = require('node:test');
const assert = require('node:assert/strict');
const admin = require('firebase-admin');
const {HttpsError} = require('firebase-functions/v2/https');
const {createFiscalFunctions} = require('./fiscal');

const storeId = 'fiscal-flow-test';
let db;
let api;
let transmissions = [];
let originalFetch;

const customer = () => ({
  name: 'Maria Silva', document: '52998224725',
  address: {street: 'Rua A', number: '10', district: 'Centro', city: 'Goiania', cityCode: '5208707', state: 'GO', zip: '74000000'},
});
const manualInvoice = () => ({
  customer: customer(), operationCfop: '5101', paymentMethodCode: '01', additionalInfo: 'Teste de homologação',
  items: [{description: 'Brigadeiro', code: 'B1', ncm: '19059090', unit: 'un', quantity: 2, unitPrice: 10, discount: 0, origin: 0, csosn: '102', pisCst: '49', cofinsCst: '49'}],
});
const invoke = (name, data, uid = 'owner') => api[name]({auth: {uid}, data: {lojaId: storeId, ...data}});

before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw new Error('Execute este teste pelo emulador Firestore.');
  process.env.FISCAL_SERVICE_URL = 'http://127.0.0.1:19999';
  originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    const payload = JSON.parse(options.body);
    transmissions.push({path, payload});
    const response = path === '/capabilities' ? {inutilize: true, year: new Date().getUTCFullYear()}
      : path === '/validate' ? {ok: true, errors: [], warnings: []}
      : path === '/issue' ? {status: 'authorized', key: `key-${payload.invoice.model}-${payload.invoice.number}`, protocol: `protocol-${payload.invoice.number}`, cStat: 100, xMotivo: 'Autorizado'}
        : path === '/cancel' ? {status: 'cancelled', cancelProtocol: 'cancel-123', cStat: 135, xMotivo: 'Evento registrado'}
          : path === '/inutilize' ? {status: 'inutilized', protocol: 'inut-123', cStat: 102, xMotivo: 'Inutilização homologada'}
            : {error: 'Rota inesperada'};
    return {ok: !response.error, status: response.error ? 404 : 200, text: async () => JSON.stringify(response)};
  };
  admin.initializeApp({projectId: 'demo-fiscal-flow'});
  db = admin.firestore();
  const store = db.collection('lojas').doc(storeId);
  await Promise.all([
    store.collection('fiscalConfig').doc('issuer').set({cnpj: '37185245000140', legalName: 'Ana Guimarães Doceria', stateRegistration: '108911454', taxRegime: 1, address: {street: 'Av Comercial', number: '441', district: 'Centro', city: 'Goiania', cityCode: '5208707', state: 'GO', zip: '74465120'}}),
    store.collection('fiscalConfig').doc('settings').set({environment: 'homologation', nfeSeries: 1, nfceSeries: 2, operationNature: 'Venda', defaultPaymentMethodCode: '01'}),
    store.collection('fiscalConfig').doc('certificate').set({status: 'active', certPfxSecretVersion: 'projects/demo/secrets/cert/versions/1', certPasswordSecretVersion: 'projects/demo/secrets/password/versions/1', nfceCscSecretVersion: 'projects/demo/secrets/csc/versions/1', nfceCscIdSecretVersion: 'projects/demo/secrets/csc-id/versions/1'}),
  ]);
  api = createFiscalFunctions({
    admin, db, HttpsError, onCall: (...args) => args.at(-1), logger: {error: () => {}},
    verifyManagementAccess: async (uid) => uid === 'owner' ? {role: 'dono', allStores: true} : {role: 'gerente', stores: ['outra-loja']},
    verifyStoreReadAccess: async (uid) => uid === 'owner' ? {role: 'dono', allStores: true} : {role: 'gerente', stores: ['outra-loja']},
    userHasAccessToStores: (stores, requested) => requested.every((id) => stores.includes(id)),
    STORE_ALL_KEY: 'all',
  });
});

after(async () => {
  global.fetch = originalFetch;
  delete process.env.FISCAL_SERVICE_URL;
  await admin.app().delete();
});

test('rascunho persiste sem numeração ou transmissão; checagem encontra campos, correção libera e emissão é única', async () => {
  const draft = manualInvoice();
  draft.customer.document = '52998224726';
  draft.customer.address.zip = '74000';
  draft.items[0].ncm = '';
  const saved = await invoke('fiscalSaveDraft', {model: 55, manualInvoice: draft});
  assert.equal(saved.status, 'draft');
  const ref = db.collection('lojas').doc(storeId).collection('invoices').doc(saved.draftId);
  const stored = (await ref.get()).data();
  assert.equal(stored.number, null);
  assert.equal(stored.manualInvoice.customer.name, 'Maria Silva');
  assert.equal(transmissions.length, 0);

  const invalid = await invoke('fiscalCheckDraft', {draftId: saved.draftId});
  assert.equal(invalid.ok, false);
  assert.match(invalid.errors.join(' '), /CPF\/CNPJ inválido/);
  assert.match(invalid.errors.join(' '), /CEP deve possuir 8 dígitos/);
  assert.match(invalid.errors.join(' '), /NCM válido/);
  await assert.rejects(invoke('fiscalIssueDraft', {draftId: saved.draftId, model: 55}), /CPF\/CNPJ inválido/);
  assert.equal(transmissions.length, 0);

  const corrected = manualInvoice();
  await invoke('fiscalSaveDraft', {draftId: saved.draftId, model: 55, manualInvoice: corrected});
  const ready = await invoke('fiscalCheckDraft', {draftId: saved.draftId});
  assert.equal(ready.ok, true);
  assert.equal(ready.preview.model, 55);
  assert.equal(ready.preview.number, null);
  assert.equal(ready.preview.totals.invoice, 20);
  assert.equal(ready.preview.customer.name, 'Maria Silva');
  const [first, second] = await Promise.all([
    invoke('fiscalIssueDraft', {draftId: saved.draftId, model: 55}),
    invoke('fiscalIssueDraft', {draftId: saved.draftId, model: 55}),
  ]);
  assert.ok([first, second].some((result) => result.status === 'authorized'));
  assert.ok([first, second].every((result) => ['authorized', 'validating'].includes(result.status)));
  assert.equal(transmissions.filter((entry) => entry.path === '/issue').length, 1);
  assert.equal(transmissions.find((entry) => entry.path === '/issue').payload.invoice.model, 55);
  assert.equal((await ref.get()).get('status'), 'authorized');
  await assert.rejects(invoke('fiscalSaveDraft', {draftId: saved.draftId, model: 55, manualInvoice: corrected}), /Somente rascunhos/);
});

test('NFC-e permanece no modelo 65; cancelamento e inutilização usam eventos separados', async () => {
  const saved = await invoke('fiscalSaveDraft', {model: 65, manualInvoice: manualInvoice()});
  const ready = await invoke('fiscalCheckDraft', {draftId: saved.draftId});
  assert.equal(ready.ok, true);
  const issued = await invoke('fiscalIssueDraft', {draftId: saved.draftId, model: 65});
  assert.equal(issued.status, 'authorized');
  assert.equal(transmissions.filter((entry) => entry.path === '/issue').at(-1).payload.invoice.model, 65);
  const repeated = await invoke('fiscalIssueDraft', {draftId: saved.draftId, model: 55});
  assert.equal(repeated.status, 'authorized');
  const cancelled = await invoke('fiscalCancelInvoice', {invoiceId: saved.draftId, reason: 'Erro operacional confirmado pela loja'});
  assert.equal(cancelled.cancellationAccepted, true);
  const invoice = (await db.collection('lojas').doc(storeId).collection('invoices').doc(saved.draftId).get()).data();
  assert.equal(invoice.cancelProtocol, 'cancel-123');
  assert.equal(invoice.status, 'cancelled');
  await assert.rejects(invoke('fiscalCancelInvoice', {invoiceId: saved.draftId, reason: 'Erro operacional confirmado pela loja'}), /Somente notas autorizadas/);

  const base = {model: 65, series: 2, year: new Date().getUTCFullYear(), reason: 'Falha de sequência durante manutenção'};
  await assert.rejects(invoke('fiscalInutilizeNumbering', {...base, start: 1, end: 1}), /numeração já usada/);
  const result = await invoke('fiscalInutilizeNumbering', {...base, start: 2, end: 2});
  assert.equal(result.status, 'inutilized');
  assert.equal(result.protocol, 'inut-123');
  const repeatedInutilization = await invoke('fiscalInutilizeNumbering', {...base, start: 2, end: 2});
  assert.equal(repeatedInutilization.protocol, 'inut-123');
  assert.equal(transmissions.filter((entry) => entry.path === '/inutilize').length, 1);
});

test('permissão impede gravação fora da loja autorizada', async () => {
  await assert.rejects(invoke('fiscalSaveDraft', {model: 55, manualInvoice: manualInvoice()}, 'manager'), /não tem acesso fiscal/);
});

test('real Firestore transaction deduplicates clone, preserves original and leaves counters untouched', async () => {
  const sourceRef = db.collection('lojas').doc(storeId).collection('invoices').doc('original-clone-55');
  const form = manualInvoice();
  const original = {lojaId: storeId, model: 55, status: 'authorized', number: 123, series: 9, customer: form.customer, items: form.items,
    total: 999, totals: {invoice: 999}, operationCfop: '5101', paymentMethodCode: '01', key: 'original-key', protocol: 'original-protocol',
    history: [{status: 'authorized', message: 'Original'}]};
  await sourceRef.set(original);
  const counterRef = db.collection('lojas').doc(storeId).collection('fiscalCounters').doc('homologation_55_1');
  const before = (await counterRef.get()).data();
  const sentBefore = transmissions.length;
  const data = {invoiceId: sourceRef.id, cloneRequestId: 'clone-emulator-confirmation-token'};
  const [a, b] = await Promise.all([invoke('fiscalCloneInvoice', data), invoke('fiscalCloneInvoice', data)]);
  assert.equal(a.draftId, b.draftId);
  const draft = (await sourceRef.parent.doc(a.draftId).get()).data();
  assert.equal(draft.status, 'draft');
  assert.equal(draft.number, null);
  assert.equal(draft.key, undefined);
  assert.equal(draft.protocol, undefined);
  assert.equal(draft.total, 20);
  assert.equal(draft.history.length, 1);
  assert.deepEqual((await sourceRef.get()).data(), original);
  assert.deepEqual((await counterRef.get()).data(), before);
  assert.equal(transmissions.length, sentBefore);
  assert.equal((await invoke('fiscalCheckDraft', {draftId: a.draftId})).ok, true);
  const edit = {...draft.manualInvoice, additionalInfo: 'Alterada', items: draft.manualInvoice.items.map((item) => ({...item, quantity: 3}))};
  await invoke('fiscalSaveDraft', {draftId: a.draftId, model: 55, manualInvoice: edit});
  assert.equal((await sourceRef.parent.doc(a.draftId).get()).data().total, 30);
});

test('real Firestore numbering changes atomically audit and reject stale revisions, used numbers and conflicting confirmations', async () => {
  const row = (await invoke('fiscalGetNumbering', {})).sequences.find((entry) => entry.model === 55);
  const base = {model: 55, series: row.series, environment: row.environment, issuerCnpj: row.issuerCnpj,
    expectedNextNumber: row.nextNumber, expectedRevision: row.revision, confirmed: true, nextNumber: 500,
    changeRequestId: 'integration-numbering-request-500'};
  const previousTransmissions = transmissions.length;
  const [a, b] = await Promise.all([invoke('fiscalSetNextNumber', base), invoke('fiscalSetNextNumber', base)]);
  assert.equal(a.nextNumber, 500);
  assert.equal(b.nextNumber, 500);
  const counterRef = db.collection('lojas').doc(storeId).collection('fiscalCounters').doc('homologation_55_1');
  assert.equal((await counterRef.get()).get('nextNumber'), 500);
  const audits = await db.collection('auditLogs').where('action', '==', 'fiscal_numbering_manually_changed').get();
  assert.equal(audits.size, 1);
  assert.equal(audits.docs[0].get('after.nextNumber'), 500);
  assert.equal(audits.docs[0].get('uid'), 'owner');
  await assert.rejects(invoke('fiscalSetNextNumber', {...base, nextNumber: 501, changeRequestId: 'integration-numbering-stale-501'}), /numeração mudou/);
  const current = (await invoke('fiscalGetNumbering', {})).sequences.find((entry) => entry.model === 55);
  const fresh = {...base, expectedNextNumber: current.nextNumber, expectedRevision: current.revision};
  const results = await Promise.allSettled([
    invoke('fiscalSetNextNumber', {...fresh, nextNumber: 600, changeRequestId: 'integration-numbering-change-600'}),
    invoke('fiscalSetNextNumber', {...fresh, nextNumber: 700, changeRequestId: 'integration-numbering-change-700'}),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(transmissions.length, previousTransmissions);
  const used = (await invoke('fiscalGetNumbering', {})).sequences.find((entry) => entry.model === 55);
  await assert.rejects(invoke('fiscalSetNextNumber', {...base, expectedNextNumber: used.nextNumber, expectedRevision: used.revision,
    nextNumber: 1, changeRequestId: 'integration-numbering-used-number'}), /conhecido/);
});

test('real Firestore reserves unique numbers for concurrent new drafts and one reservation for same-attempt double click', async () => {
  const counter = db.collection('lojas').doc(storeId).collection('fiscalCounters').doc('homologation_55_1');
  const before = (await counter.get()).get('nextNumber');
  const a = await invoke('fiscalSaveDraft', {model: 55, manualInvoice: manualInvoice()});
  const b = await invoke('fiscalSaveDraft', {model: 55, manualInvoice: manualInvoice()});
  await Promise.all([invoke('fiscalCheckDraft', {draftId: a.draftId}), invoke('fiscalCheckDraft', {draftId: b.draftId})]);
  assert.equal((await counter.get()).get('nextNumber'), before);
  const issuedBefore = transmissions.filter((item) => item.path === '/issue').length;
  await Promise.all([invoke('fiscalIssueDraft', {draftId: a.draftId, model: 55}), invoke('fiscalIssueDraft', {draftId: a.draftId, model: 55}), invoke('fiscalIssueDraft', {draftId: b.draftId, model: 55})]);
  const numbers = await Promise.all([a, b].map(async (draft) => (await counter.parent.parent.collection('invoices').doc(draft.draftId).get()).get('number')));
  assert.deepEqual(numbers.sort((x, y) => x - y), [before, before + 1]);
  assert.equal((await counter.get()).get('nextNumber'), before + 2);
  assert.equal(transmissions.filter((item) => item.path === '/issue').length, issuedBefore + 2);
  const blocks = await Promise.all(numbers.map((number) => counter.parent.parent.collection('fiscalNumberBlocks').doc(`homologation_55_1_${number}`).get()));
  assert.ok(blocks.every((block) => block.exists && block.get('status') === 'reserved'));
});

test('prévia fiscal conserva destinatário do pedido e permite conferência manual do cadastro operacional', async () => {
  const sentBefore = transmissions.length;
  const {OPERATIONAL_PROFILES, sanitizeOperationalPatch} = require('./crm-operational-contact');
  const {key} = require('./customer-store-relationship');
  const contact = sanitizeOperationalPatch({nome: 'Contato da loja', cpf: '04.252.011/0001-10',
    endereco: 'Rua operacional', bairro: 'Centro', cidade: 'Anápolis', uf: 'GO', cep: '75000-000', codigoIbge: '5201108'});
  const clientId = 'customer-fiscal-compatibility';
  await db.doc('clientes/' + clientId).set({nome:'Cadastro legado', documento:'04252011000110',
    address:{logradouro:'Endereço legado', numero:'18', complemento:'Fundos', bairro:'Centro',
      cidade:'Anápolis', codigoMunicipio:'5201108', uf:'GO', cep:'75000000'}});
  await db.doc(OPERATIONAL_PROFILES + '/' + key(storeId, clientId)).set({storeId, customerId:clientId, fields:contact, version:1});
  const orderRef = db.doc(`lojas/${storeId}/pedidos/customer-fiscal-compatibility`);
  const order = {clienteId:clientId, clienteNome:'Nome do pedido', clienteDocumento:'52998224725', status:'Finalizado',
    clienteEnderecoFiscal:{logradouro:'Rua do pedido', numero:'20', complemento:'Sala B', bairro:'Centro',
      cidade:'Goiânia', codigoMunicipio:'5208707', uf:'GO', cep:'74000000'},
    formaPagamento:'Dinheiro', itens:manualInvoice().items};
  await orderRef.set(order);
  const fiscalOrder = await invoke('fiscalValidateOrder', {orderId:orderRef.id, modelOverride:55, operationCfop:'5101'});
  assert.equal(fiscalOrder.preview.customer.document,'52998224725');
  assert.equal(fiscalOrder.preview.customer.address.cityCode,'5208707');
  assert.equal(fiscalOrder.preview.customer.address.number,'20');
  assert.equal(fiscalOrder.preview.customer.address.complement,'Sala B');

  const legacyRef = db.doc(`lojas/${storeId}/pedidos/customer-fiscal-legacy`);
  await legacyRef.set({clienteId:clientId,status:'Finalizado',formaPagamento:'Dinheiro',itens:manualInvoice().items});
  const legacy = await invoke('fiscalValidateOrder', {orderId:legacyRef.id, modelOverride:55, operationCfop:'5101'});
  assert.equal(legacy.preview.customer.document,'04252011000110');
  assert.equal(legacy.preview.customer.address.street,'Endereço legado');
  assert.equal(legacy.preview.customer.address.cityCode,'5201108');
  assert.equal(legacy.preview.customer.address.complement,'Fundos');

  const draft = {...manualInvoice(), customer:{name:contact.nome, document:contact.cpf, address:{
    street:contact.endereco, district:contact.bairro, city:contact.cidade, state:contact.uf,
    zip:contact.cep, cityCode:contact.codigoIbge,
  }}};
  const saved = await invoke('fiscalSaveDraft', {model:55, manualInvoice:draft});
  const checked = await invoke('fiscalCheckDraft', {draftId:saved.draftId});
  assert.equal(checked.ok,true,checked.errors?.join(', '));
  assert.equal(checked.preview.customer.document,'04252011000110');
  assert.equal(checked.preview.customer.address.cityCode,'5201108');
  assert.deepEqual((await orderRef.get()).data(),order);
  assert.ok(transmissions.slice(sentBefore).every(request => request.path === '/validate'));
});
