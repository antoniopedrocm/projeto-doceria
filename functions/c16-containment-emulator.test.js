const { test, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const admin = require('firebase-admin');
const { initializeTestEnvironment, assertSucceeds } = require('@firebase/rules-unit-testing');
const { doc, getDoc } = require('firebase/firestore');
const projectId = 'demo-c16-persistent';
if (process.env.FIRESTORE_EMULATOR_HOST !== '127.0.0.1:8185' ||
    process.env.GCLOUD_PROJECT !== projectId) {
  throw new Error('O ensaio exige o emulador dedicado em loopback e o projeto demo.');
}
process.env.FIREBASE_CONFIG = JSON.stringify({ projectId });
process.env.FIREBASE_AUTH_EMULATOR_HOST = '127.0.0.1:1';
process.env.FUNCTIONS_EMULATOR = 'true';

const flags = ['C16_PAUSE_CUSTOMER_API', 'C16_PAUSE_ORDER_EDIT', 'C16_PAUSE_PHONE_CLAIM'];
for (const flag of flags) delete process.env[flag];
const failures = new Set();
const hits = { directory: 0, order: 0, confirm: 0, send: 0, verify: 0 };
const fail = () => Object.assign(new Error('Indisponibilidade persistente no ensaio'), { httpStatus: 503 });

const directoryModule = require('./staff-customer-directory');
const orderModule = require('./admin-order-edit');
const claimModule = require('./customer-phone-claim');
const mountDirectory = directoryModule.mountStaffCustomerDirectory;
directoryModule.mountStaffCustomerDirectory = (app, directory, verify) => mountDirectory(app, {
  ...directory,
  list: (...args) => {
    hits.directory++;
    if (failures.has('directory')) throw fail();
    return directory.list(...args);
  },
}, verify);
const createEditor = orderModule.createAdminOrderEdit;
orderModule.createAdminOrderEdit = (...args) => {
  const editor = createEditor(...args);
  return { ...editor, save: async request => {
    hits.order++;
    if (failures.has('order')) throw fail();
    return editor.save(request);
  } };
};
const createClaim = claimModule.createCustomerPhoneClaim;
claimModule.createCustomerPhoneClaim = (...args) => {
  const claim = createClaim(...args);
  return { ...claim, confirm: async request => {
    hits.confirm++;
    if (failures.has('confirm')) throw fail();
    return claim.confirm(request);
  } };
};
require('./address-verification-provider').createAddressVerificationProvider = () => ({
  load: async () => ({
    channels: { sms: { projectId: 'fixture', enterpriseSiteKey: 'fixture-enterprise-key' } },
    policy: { otpMs: 300000, resendMs: 60000, phoneHourly: 5, ipHourly: 10, globalDaily: 100, maxAttempts: 5 },
  }),
  start: async () => { hits.send++; return { fixture: true }; },
  verify: async () => { hits.verify++; return true; },
});
const originalFetch = global.fetch;
global.fetch = (url, opts) => {
  if (new URL(url).hostname !== '127.0.0.1') throw Error('Rede externa proibida neste ensaio');
  return originalFetch(url, opts);
};

const funcs = require('./index');
const { createCustomerRegistry } = require('./customer-registry');
const { relationshipRef } = require('./customer-store-relationship');
const db = admin.firestore();
const registry = createCustomerRegistry({ db });
const server = http.createServer(funcs.api);
const phone = '62985550122';
const user = { uid: 'fixture-legacy', email: 'fixture@example.test',
  providerData: [{ providerId: 'password', uid: 'fixture@example.test' }] };
const claimAuth = { uid: user.uid, token: { email: user.email, firebase: { identities: { email: [user.email] } } } };
const order = db.doc('lojas/matriz/pedidos/fixture-order');
const originalOrder = { lojaId: 'matriz', status: 'Pendente', paymentMode: 'AGREED_LATER',
  paymentStatus: 'PENDING', total: 25, itens: [] };
let base, customer, rules, claimRequest;

before(async () => {
  const auth = admin.auth();
  auth.verifyIdToken = async uid => ({ uid });
  auth.getUser = async uid => {
    assert.equal(uid, user.uid);
    return user;
  };
  rules = await initializeTestEnvironment({ projectId, firestore: { host: '127.0.0.1', port: 8185,
    rules: fs.readFileSync(require('node:path').join(__dirname, '..', 'firestore.rules'), 'utf8') } });
  await rules.clearFirestore();
  await db.doc('integrations/customerRegistry').set({ state: 'READY' });
  for (const store of ['matriz', 'garavelo']) {
    await db.doc('lojas/' + store).set({ ativo: true, nome: store });
    await db.doc('users/' + store).set({ role: 'atendente', ativo: true, lojaIds: [store],
      permissions: { clientes: true, pedidos: true, financeiro: false } });
  }
  await db.doc('lojas/matriz/configuracoes/config').set({ manualOverride: { mode: 'force_open' } });
  await db.doc('lojas/matriz/produtos/fixture').set({ nome: 'Item sintético', preco: 10, estoque: 10, ativo: true, status: 'Ativo' });
  customer = await registry.createOrGet({ phone, data: { nome: 'Cliente sintético', enderecos: [] } });
  await order.set({ ...originalOrder, clienteId: customer.customerId });
  const listener = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listener;
  base = 'http://127.0.0.1:' + server.address().port;
  const request = { auth: claimAuth, rawRequest: { ip: '127.0.0.1' }, data: { phone, storeId: 'matriz' } };
  const { challengeId } = await funcs.customerPhoneClaimStart.run(request);
  claimRequest = { ...request, data: { ...request.data, challengeId, code: '123456' } };
});

after(async () => {
  for (const flag of flags) delete process.env[flag];
  if (server.listening) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  global.fetch = originalFetch;
  await rules?.cleanup();
  await admin.app().delete();
});

afterEach(() => {
  failures.clear();
  for (const flag of flags) delete process.env[flag];
});

async function httpRequest(path, { method = 'GET', uid, payload } = {}) {
  const headers = uid ? { Authorization: 'Bearer ' + uid } : {};
  if (payload) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + path, { method, headers, body: payload && JSON.stringify(payload) });
  return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
}
const list = (store, uid = store) => httpRequest('/clientes/diretorio?lojaId=' + store + '&usage=crm', { uid });
const unavailable = e => e.code === 'unavailable';

test('persistent directory failure is contained before processing and checkout remains available', async () => {
  failures.add('directory');
  assert.equal((await list('matriz')).status, 503);
  assert.equal((await list('matriz')).status, 503);
  const before = (await db.doc('clientes/' + customer.customerId).get()).data();
  const calls = hits.directory;
  process.env.C16_PAUSE_CUSTOMER_API = 'true';
  for (const [path, method] of [
    ['/clientes/diretorio?lojaId=matriz', 'GET'],
    ['/clientes', 'POST'],
    ['/CLIENTES/' + customer.customerId, 'PUT'],
    ['/clientes/' + customer.customerId, 'DELETE'],
    ['/admin/customer-preview/profile', 'GET'],
  ]) {
    const response = await httpRequest(path, { uid: 'matriz', method });
    assert.equal(response.status, 503, path);
    assert.equal(response.body.code, 'C16_OPERATION_PAUSED');
    assert.equal(response.cache, 'no-store');
  }
  assert.equal(hits.directory, calls);
  assert.deepEqual((await db.doc('clientes/' + customer.customerId).get()).data(), before);
  await assertSucceeds(getDoc(doc(rules.authenticatedContext('matriz').firestore(), order.path)));

  const identity = await httpRequest('/checkout/identity', { method: 'POST',
    payload: { storeId: 'matriz', mode: 'guest' } });
  assert.equal(identity.status, 200);
  const weak = await funcs.lookupClientByPhone.run({
    data: { telefone: phone, lojaId: 'matriz' }, rawRequest: { ip: '127.0.0.1' },
  });
  for (const [i, session] of [identity.body, weak.checkoutIdentity].entries()) {
    const checkout = await httpRequest('/checkout/confirmar', { method: 'POST', payload: {
      lojaId: 'matriz', checkoutIdentityToken: session.token, checkoutIdentityRevision: session.revision,
      idempotencyKey: 'fixture-contained-checkout-' + i,
      cliente: { nome: 'Cliente sintético', telefone: phone, endereco: 'Retirar na Loja' },
      itens: [{ produtoId: 'fixture', quantity: 1, preco: 10 }],
      subtotal: 10,
      delivery: { pickup: true }, pagamento: { mode: 'AGREED_LATER', forma: 'A combinar' },
      whatsappConsent: { accepted: false, version: 'order-confirmation-v1' },
    } });
    assert.equal(checkout.status, 200, JSON.stringify(checkout.body));
    const placed = (await db.doc('lojas/matriz/pedidos/' + checkout.body.id).get()).data();
    assert.equal(placed.paymentStatus, 'PENDING');
    assert.equal(placed.paymentId, undefined);
  }
  assert.equal((await relationshipRef(db, 'matriz', customer.customerId).get()).exists, false);
  failures.delete('directory');
  process.env.C16_PAUSE_CUSTOMER_API = 'false';
  assert.deepEqual((await list('matriz')).body.clients, []);
  assert.equal((await list('matriz', 'garavelo')).status, 403);
});

test('persistent order failure is contained and a replay after recovery preserves financial data', async () => {
  const request = { auth: { uid: 'matriz' }, data: { storeId: 'matriz', orderId: order.id,
    requestId: 'fixture-containment-edit-1', expectedRevision: 0, expectedStatus: 'Pendente',
    mode: 'STATUS', patch: { status: 'Em Produção' } } };
  const snapshot = (await order.get()).data();
  failures.add('order');
  await assert.rejects(funcs.adminOrderSave.run(request), /Indisponibilidade persistente/);
  await assert.rejects(funcs.adminOrderSave.run(request), /Indisponibilidade persistente/);
  const calls = hits.order;
  process.env.C16_PAUSE_ORDER_EDIT = 'true';
  await assert.rejects(funcs.adminOrderSave.run(request), unavailable);
  await assert.rejects(funcs.adminOrderSave.run(request), unavailable);
  assert.equal(hits.order, calls);
  assert.deepEqual((await order.get()).data(), snapshot);
  const history = await funcs.adminOrderHistory.run({ auth: { uid: 'matriz' }, data: { storeId: 'matriz', orderId: order.id } });
  assert.deepEqual(history.events, []);
  failures.delete('order');
  delete process.env.C16_PAUSE_ORDER_EDIT;
  assert.equal((await funcs.adminOrderSave.run(request)).revision, 1);
  assert.equal((await funcs.adminOrderSave.run(request)).duplicate, true);
  await assert.rejects(funcs.adminOrderSave.run({ ...request, auth: { uid: 'garavelo' } }), e => e.code === 'permission-denied');
  await assert.rejects(funcs.adminOrderReceivePayment.run({ auth: { uid: 'matriz' },
    data: { storeId: 'matriz', orderId: order.id, requestId: 'fixture-containment-payment-1',
      expectedRevision: 1, expectedTotalCents: 2500, methodLabel: 'Dinheiro', confirmed: true },
  }), e => e.code === 'permission-denied');
  const saved = (await order.get()).data();
  assert.equal(saved.total, snapshot.total);
  assert.equal(saved.paymentStatus, snapshot.paymentStatus);
  assert.equal(saved.manualPaymentReceipt, undefined);
  assert.equal((await order.collection('auditEvents').get()).size, 1);
});

test('persistent confirmation fault is contained, recovery verifies and retains exactly one voluntary link', async () => {
  const customerRef = db.doc('clientes/' + customer.customerId);
  const link = relationshipRef(db, 'matriz', customer.customerId);
  const snapshot = (await customerRef.get()).data();
  failures.add('confirm');
  await assert.rejects(funcs.customerPhoneClaimConfirm.run(claimRequest), /Indisponibilidade persistente/);
  await assert.rejects(funcs.customerPhoneClaimConfirm.run(claimRequest), /Indisponibilidade persistente/);
  const calls = hits.confirm;
  process.env.C16_PAUSE_PHONE_CLAIM = 'configured-incorrectly';
  await assert.rejects(funcs.customerPhoneClaimStart.run(claimRequest), unavailable);
  await assert.rejects(funcs.customerPhoneClaimConfirm.run(claimRequest), unavailable);
  await assert.rejects(funcs.customerPhoneClaimConfirm.run(claimRequest), unavailable);
  assert.equal(hits.confirm, calls);
  assert.equal(hits.send, 1);
  assert.equal(hits.verify, 0);
  assert.deepEqual((await customerRef.get()).data(), snapshot);
  assert.equal((await link.get()).exists, false);
  failures.delete('confirm');
  process.env.C16_PAUSE_PHONE_CLAIM = 'false';
  assert.equal((await funcs.customerPhoneClaimConfirm.run(claimRequest)).customer.id, customer.customerId);
  const persisted = (await link.get()).data();
  assert.equal(persisted.source, 'VERIFIED_CLAIM');
  process.env.C16_PAUSE_PHONE_CLAIM = 'true';
  await assert.rejects(funcs.customerPhoneClaimConfirm.run(claimRequest), unavailable);
  delete process.env.C16_PAUSE_PHONE_CLAIM;
  await assert.rejects(funcs.customerPhoneClaimConfirm.run(claimRequest), e => e.code === 'permission-denied');
  assert.deepEqual((await link.get()).data(), persisted);
  assert.equal((await db.collection('clientes').get()).size, 1);
  assert.equal((await db.collection('integrations/customerRegistry/audit').get()).size, 1);
  assert.deepEqual((await list('matriz')).body.clients.map(item => item.id), [customer.customerId]);
  assert.deepEqual((await list('garavelo')).body.clients, []);
});
