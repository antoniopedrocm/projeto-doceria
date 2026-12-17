const {before, after, test} = require('node:test');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {initializeTestEnvironment, assertSucceeds, assertFails} = require('@firebase/rules-unit-testing');
const firestore = require('firebase/firestore');
const {doc, setDoc, getDocFromServer, deleteDoc, collection, getDocs, connectFirestoreEmulator, getFirestore, updateDoc, serverTimestamp} = firestore;
const {ref, uploadBytes, getMetadata, deleteObject, listAll} = require('firebase/storage');
const {initializeApp, deleteApp} = require('firebase/app');
const {getAuth, connectAuthEmulator, signInWithEmailAndPassword} = require('firebase/auth');
const {getFunctions, connectFunctionsEmulator, httpsCallable} = require('firebase/functions');
const admin = require('firebase-admin');
const {pathToFileURL} = require('node:url');
const {JSDOM} = require('jsdom');

const projectId = 'demo-security-remediation';
const bucket = projectId + '.appspot.com';
const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5xkAAAAASUVORK5CYII=', 'base64');
const metadata = {contentType: 'image/png'};
const password = 'fixture-emulator-password';
const apps = [];
let env;
let adminApp;

before(async () => {
  for (const name of ['FIRESTORE_EMULATOR_HOST', 'FIREBASE_STORAGE_EMULATOR_HOST', 'FIREBASE_AUTH_EMULATOR_HOST']) {
    if (!/^127\.0\.0\.1:\d+$/.test(process.env[name] || '')) throw new Error('Run with local emulators only.');
  }
  adminApp = admin.initializeApp({projectId}, 'product-image-fixtures');
  env = await initializeTestEnvironment({
    projectId,
    firestore: {rules: readFileSync(join(__dirname, '../firestore.rules'), 'utf8')},
    storage: {rules: readFileSync(join(__dirname, '../storage.rules'), 'utf8')},
  });
  await env.withSecurityRulesDisabled(async context => {
    const db = context.firestore();
    for (const store of ['matriz', 'garavelo', 'new-store', 'locked']) {
      await setDoc(doc(db, 'lojas', store), store === 'locked' ? {deletionLock: 'pending'} : {});
    }
    for (const [uid, profile] of Object.entries({
      matriz: {role: 'atendente', lojaIds: ['matriz'], lojaId: 'garavelo', permissions: {produtos: false}},
      garavelo: {role: 'gerente', lojas: ['garavelo'], permissions: {produtos: false}},
      owner: {role: 'dono', lojaId: 'matriz'},
      global: {role: 'dono'},
      inactive: {role: 'atendente', lojaId: 'matriz', ativo: false, permissions: {produtos: true}},
      denied: {role: 'atendente', lojaId: 'matriz'},
      managerDenied: {role: 'gerente', lojaId: 'matriz', permissions: {produtos: true}},
      ownerDenied: {role: 'dono', lojaId: 'matriz'},
      customer: {role: 'cliente', lojaId: 'matriz', permissions: {produtos: true}},
      disabled: {role: 'atendente', lojaId: 'matriz', permissions: {produtos: true}},
      legacyStaff: {role: 'funcionario', lojaId: 'matriz', permissions: {produtos: true}},
      gestora: {role: 'gestora', lojaId: 'garavelo', permissions: {produtos: true}},
      proprietario: {role: 'proprietario', lojaId: 'matriz', permissions: {produtos: true}},
      colaboradora: {role: 'colaboradora', lojaId: 'matriz'},
      aliasNoProducts: {role: 'colaboradora', lojaId: 'matriz'},
      aliasInactive: {role: 'gestora', lojaId: 'garavelo', status: ' INATIVO '},
      aliasGlobal: {role: '  PrOpRiEtÁrIa  '},
      aliasNewStore: {role: '  FuNcIoNÁrIa  ', lojaIds: ['new-store'], permissions: {produtos: true}},
      unknownRole: {role: 'super_administrador_externo', lojaId: 'matriz', permissions: {produtos: true}},
      accountant: {role: 'contador', lojaId: 'matriz', permissions: {produtos: true}},
      stockDenied: {role: 'gerente', lojaId: 'matriz', permissions: {produtos: true, pedidos: true, fornecedores: true}},
      ordersOnly: {role: 'gerente', lojaId: 'matriz'},
      suppliersOnly: {role: 'gerente', lojaId: 'matriz'},
    })) {
      await setDoc(doc(db, 'users', uid), profile);
      await adminApp.auth().createUser({uid, email: uid + '@example.test', password, disabled: uid === 'disabled'});
    }
    await adminApp.auth().createUser({uid: 'noProfile', email: 'noProfile@example.test', password});
    for (const [uid, allowed] of Object.entries({matriz: true, managerDenied: false, ownerDenied: false, colaboradora: true})) {
      await setDoc(doc(db, 'customProfiles', uid), {permissions: {produtos: allowed}});
    }
    for (const [uid, permissions] of Object.entries({
      stockDenied: {produtos: false, pedidos: false, fornecedores: false},
      ordersOnly: {produtos: false, pedidos: true, fornecedores: false},
      suppliersOnly: {produtos: false, pedidos: false, fornecedores: true},
    })) {
      await setDoc(doc(db, 'customProfiles', uid), {permissions});
    }
    const storage = context.storage('gs://' + bucket);
    await uploadBytes(ref(storage, 'fiscal/matriz/invoices/synthetic/document.xml'), image);
    await uploadBytes(ref(storage, 'products/123_existing.png'), image, metadata);
    await uploadBytes(ref(storage, 'products/123_private.xml'), image, {contentType: 'text/xml'});
    await uploadBytes(ref(storage, 'products/matriz/existing.png'), image, metadata);
    await uploadBytes(ref(storage, 'products/garavelo/existing.png'), image, metadata);
  });
});

after(async () => {
  for (const app of apps) await deleteApp(app);
  await env?.cleanup();
  await adminApp?.delete();
});

const object = (uid, path) => ref(
  (uid ? env.authenticatedContext(uid) : env.unauthenticatedContext()).storage('gs://' + bucket), path,
);

async function productSession(uid) {
  const app = initializeApp({projectId, apiKey: 'demo-emulator-key'}, `product-image-${apps.length}`);
  apps.push(app);
  const auth = getAuth(app);
  connectAuthEmulator(auth, 'http://' + process.env.FIREBASE_AUTH_EMULATOR_HOST, {disableWarnings: true});
  if (uid) await signInWithEmailAndPassword(auth, uid + '@example.test', password);
  const functions = getFunctions(app, 'us-central1');
  connectFunctionsEmulator(functions, '127.0.0.1', 5001);
  const upload = httpsCallable(functions, 'uploadProductImage');
  const db = getFirestore(app);
  connectFirestoreEmulator(db, '127.0.0.1', Number(process.env.FIRESTORE_EMULATOR_HOST.split(':').pop()));
  return {db, email: auth.currentUser?.email, upload: (storeId, overrides = {}) => upload({
    storeId, contentType: 'image/png', data: image.toString('base64'), ...overrides,
  }).then(result => result.data.imageUrl)};
}

async function uploader(uid) {
  return (await productSession(uid)).upload;
}

const rejected = (operation, code) => assert.rejects(operation, {code: 'functions/' + code});

async function expectPublicImage(url) {
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), image);
}

function expectMenuPhoto(menu, product) {
  const html = readFileSync(join(__dirname, '../crm/public/cardapio-' + menu + '.html'), 'utf8');
  const renderer = html.slice(html.indexOf('function renderMenu()'), html.indexOf('function updateCartInfo()'));
  const normalize = html.slice(html.indexOf('function normalizeActiveProducts('), html.indexOf('function findLatestProductForCartItem('));
  const dom = new JSDOM('<main></main><nav></nav>', {url: 'https://example.test', runScripts: 'outside-only'});
  try {
    dom.window.fixtureProduct = product;
    dom.window.eval([
      'const productList = document.querySelector("main"); const subcategoryNav = document.querySelector("nav");',
      'const setupScrollSpy = () => {}; const subcategoryOrder = [];',
      'const publicStore = {catalog: {category: fixtureProduct.categoria}};',
      normalize, 'const allProducts = normalizeActiveProducts([fixtureProduct]);', renderer, 'renderMenu();',
    ].join('\n'));
    assert.equal(dom.window.document.querySelector('main img')?.src, product.imageUrl);
  } finally {
    dom.window.close();
  }
}

function legacyUrl() {
  return `http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}/v0/b/${bucket}/o/products%2F123_existing.png?alt=media`;
}

test('only individual catalog images are public and legacy images cannot be changed', async () => {
  await expectPublicImage(legacyUrl());
  for (const uid of [null, 'customer', 'matriz', 'garavelo', 'owner']) {
    await assertSucceeds(getMetadata(object(uid, 'products/123_existing.png')));
    await assertSucceeds(getMetadata(object(uid, 'products/matriz/existing.png')));
    await assertFails(getMetadata(object(uid, 'products/123_private.xml')));
    await assertFails(listAll(object(uid, 'products/matriz')));
    await assertFails(uploadBytes(object(uid, 'products/123_existing.png'), image, metadata));
    await assertFails(deleteObject(object(uid, 'products/123_existing.png')));
    const fiscal = object(uid, 'fiscal/matriz/invoices/synthetic/document.xml');
    await assertFails(getMetadata(fiscal));
    await assertFails(uploadBytes(fiscal, image, metadata));
    await assertFails(deleteObject(fiscal));
  }
});

test('only the callable can write photo objects, including for permitted staff', async () => {
  for (const uid of [null, 'customer', 'inactive', 'denied', 'owner', 'matriz', 'garavelo']) {
    for (const store of ['matriz', 'garavelo']) {
      await assertFails(uploadBytes(object(uid, `products/${store}/new.png`), image, metadata));
      const existing = object(uid, `products/${store}/existing.png`);
      await assertFails(uploadBytes(existing, image, metadata));
      await assertFails(deleteObject(existing));
    }
  }
});

test('authenticated upload honors effective module permissions and current store scope', async () => {
  for (const [uid, store] of [
    ['matriz', 'matriz'], ['garavelo', 'garavelo'], ['owner', 'matriz'], ['global', 'new-store'], ['legacyStaff', 'matriz'],
  ]) {
    const upload = await uploader(uid);
    const url = await upload(store);
    assert.match(decodeURIComponent(new URL(url).pathname), new RegExp('/products/' + store + '/[0-9]+_[a-f0-9-]+\\.png$'));
    await expectPublicImage(url);
    const deniedStore = store === 'matriz' ? 'garavelo' : 'matriz';
    if (uid !== 'global') await rejected(upload(deniedStore), 'permission-denied');
  }

  for (const uid of ['denied', 'managerDenied', 'ownerDenied', 'inactive', 'customer', 'noProfile']) {
    await rejected((await uploader(uid))('matriz'), 'permission-denied');
  }
  await assert.rejects(uploader('disabled'), {code: 'auth/user-disabled'});
  await rejected((await uploader(null))('matriz'), 'unauthenticated');
  const global = await uploader('global');
  for (const store of ['locked', 'unknown']) await rejected(global(store), 'permission-denied');
  await rejected(global('matriz/garavelo'), 'invalid-argument');
  await rejected(global('matriz', {contentType: 'image/svg+xml'}), 'invalid-argument');
  await rejected(global('matriz', {data: Buffer.from('not an image').toString('base64')}), 'invalid-argument');
});

test('reference replacement, reload, deletion and revocation preserve shared photos', async () => {
  const upload = await uploader('matriz');
  const product = doc(env.authenticatedContext('matriz').firestore(), 'lojas/matriz/produtos/fixture');
  const shared = doc(env.authenticatedContext('garavelo').firestore(), 'lojas/garavelo/produtos/fixture');
  await setDoc(product, {imageUrl: legacyUrl()});
  await setDoc(shared, {imageUrl: legacyUrl()});
  const replacement = await upload('matriz');
  await setDoc(product, {imageUrl: replacement}, {merge: true});
  const reloaded = doc(env.unauthenticatedContext().firestore(), product.path);
  await expectPublicImage((await getDocFromServer(reloaded)).data().imageUrl);
  await deleteDoc(product);
  assert.equal((await getDocFromServer(reloaded)).exists(), false);
  await expectPublicImage((await getDocFromServer(shared)).data().imageUrl);
  await expectPublicImage(replacement);

  await adminApp.firestore().doc('customProfiles/matriz').update({'permissions.produtos': false});
  await rejected(upload('matriz'), 'permission-denied');
  await adminApp.firestore().doc('customProfiles/matriz').update({'permissions.produtos': true});
  await adminApp.auth().updateUser('matriz', {disabled: true});
  await rejected(upload('matriz'), 'unauthenticated');
});

test('backend role normalization matches the CRM source', () => {
  execFileSync(process.execPath, [join(__dirname, '../scripts/sync-staff-role.cjs'), '--check']);
});

test('legacy management aliases retain Products permissions and store scope', async () => {
  for (const [uid, allowedStore, deniedStore] of [
    ['gestora', 'garavelo', 'matriz'],
    ['proprietario', 'matriz', 'garavelo'],
  ]) {
    const upload = await uploader(uid);
    await expectPublicImage(await upload(allowedStore));
    await rejected(upload(deniedStore), 'permission-denied');
    await adminApp.firestore().doc('customProfiles/' + uid).set({permissions: {produtos: false}});
    await rejected(upload(allowedStore), 'permission-denied');
  }

  const global = await uploader('aliasGlobal');
  await expectPublicImage(await global('new-store'));
  await expectPublicImage(await global('garavelo'));
  const assigned = await uploader('aliasNewStore');
  await expectPublicImage(await assigned('new-store'));
  await rejected(assigned('matriz'), 'permission-denied');
});

test('legacy attendants need a current Products grant and roles remain deny-by-default', async () => {
  const upload = await uploader('colaboradora');
  await expectPublicImage(await upload('matriz'));
  await rejected(upload('garavelo'), 'permission-denied');
  await adminApp.firestore().doc('customProfiles/colaboradora').update({'permissions.produtos': false});
  await rejected(upload('matriz'), 'permission-denied');

  await rejected((await uploader('aliasInactive'))('garavelo'), 'permission-denied');
  for (const uid of ['aliasNoProducts', 'unknownRole', 'accountant']) {
    await rejected((await uploader(uid))('matriz'), 'permission-denied');
  }
});

test('legacy Products operators can load their own permissions and publish photos through the CRM writer', async () => {
  const {createProductWriter} = await import(pathToFileURL(join(__dirname, '../crm/src/services/productWrites.mjs')).href);
  const commitProductChange = createProductWriter(firestore);
  for (const [uid, store] of [
    ['gestora', 'garavelo'], ['proprietario', 'matriz'], ['colaboradora', 'matriz'],
    ['aliasNewStore', 'new-store'], ['aliasGlobal', 'new-store'],
  ]) {
    // Prior tests exercised revocation. Give this scenario a fresh authorized fixture.
    await adminApp.firestore().doc('customProfiles/' + uid).set({permissions: {produtos: true}});
    const {db, email, upload} = await productSession(uid);
    assert.equal((await getDocFromServer(doc(db, 'users', uid))).exists(), true);
    assert.equal((await getDocFromServer(doc(db, 'customProfiles', uid))).data().permissions.produtos, true);
    if (uid === 'aliasGlobal') {
      assert.ok((await getDocs(collection(db, 'lojas'))).docs.some(storeDoc => storeDoc.id === store));
    }
    const product = doc(collection(db, 'lojas', store, 'produtos'));
    const logs = collection(db, 'lojas', store, 'configuracoes', 'config', 'logs');
    const write = (operation, data) => commitProductChange(product, logs, operation, data, email, 'Produto de teste');
    const original = await upload(store);
    await write('create', {nome: 'Foto de catálogo', imageUrl: original, lojaId: store, estoque: 2,
      preco: 1, categoria: uid === 'colaboradora' ? 'Festas' : 'Delivery', status: 'Ativo'});
    const replacement = await upload(store);
    await write('update', {imageUrl: replacement});
    const publicProduct = doc(env.unauthenticatedContext().firestore(), product.path);
    const catalog = collection(env.unauthenticatedContext().firestore(), 'lojas', store, 'produtos');
    assert.equal((await getDocFromServer(publicProduct)).data().imageUrl, replacement);
    const listed = (await getDocs(catalog)).docs.find(row => row.id === product.id);
    assert.equal(listed?.data().imageUrl, replacement);
    const menu = {gestora: 'garavelo', proprietario: 'matriz', colaboradora: 'festa'}[uid];
    if (menu) expectMenuPhoto(menu, {id: listed.id, ...listed.data()});
    await expectPublicImage(replacement);
    await expectPublicImage(original);

    await adminApp.firestore().doc('customProfiles/' + uid).update({'permissions.produtos': false});
    await rejected(upload(store), 'permission-denied');
    await assertFails(write('update', {imageUrl: original}));
    await assertFails(write('delete'));
    assert.equal((await getDocFromServer(publicProduct)).data().imageUrl, replacement);
    await expectPublicImage(replacement);
    await adminApp.firestore().doc('customProfiles/' + uid).update({'permissions.produtos': true});
    await write('delete');
    assert.equal((await getDocFromServer(publicProduct)).exists(), false);
    await expectPublicImage(original);
    const audit = await adminApp.firestore().collection(logs.path).where('productId', '==', product.id).get();
    assert.equal(audit.size, 3);
  }
});

test('catalog permissions do not spill into other stores, modules or protected audit records', async () => {
  const adminDb = adminApp.firestore();
  const protectedFixtures = [
    'clientes/restrito', 'lojas/garavelo/pedidos/restrito', 'lojas/matriz/contas_a_receber/restrito',
    'integrations/restrito', 'lojas/matriz/configuracoesInternas/infinitepay',
    'customerAuthIdentities/restrito', 'auditLogs/restrito',
  ];
  for (const path of protectedFixtures) {
    await adminDb.doc(path).set({lojaId: 'matriz', modulo: 'nota-fiscal'});
  }
  const legacy = (await productSession('proprietario')).db;
  await assertFails(getDocs(collection(legacy, 'lojas')));
  for (const path of [...protectedFixtures, 'users/owner', 'customProfiles/ownerDenied']) {
    await assertFails(getDocFromServer(doc(legacy, path)));
    await assertFails(updateDoc(doc(legacy, path), {unexpected: true}));
  }
  for (const uid of ['owner', 'garavelo']) {
    const {db} = await productSession(uid);
    for (const path of ['customerAuthIdentities/restrito', 'auditLogs/restrito']) {
      await assertFails(updateDoc(doc(db, path), {unexpected: true}));
      await assertFails(deleteDoc(doc(db, path)));
      await assertFails(setDoc(doc(db, path.slice(0, path.indexOf('/')) + '/novo'), {lojaId: 'matriz'}));
    }
  }

  await assertFails(setDoc(doc(legacy, 'lojas/garavelo/produtos/cruzado'), {nome: 'Outra loja'}));
  await assertFails(setDoc(doc(legacy, 'lojas/matriz/configuracoes/config/logs/avulso'), {
    action: 'Novo item adicionado em produtos', userEmail: 'proprietario@example.test',
    productId: 'inexistente', details: 'Produto', timestamp: serverTimestamp(),
  }));

  for (const uid of ['aliasNoProducts', 'aliasInactive', 'unknownRole', 'customer', 'ownerDenied', 'denied', null]) {
    const {db} = await productSession(uid);
    await assertFails(setDoc(doc(db, 'lojas/matriz/produtos/negado'), {nome: 'Sem Produtos'}));
  }
  const denied = (await productSession('denied')).db;
  const existing = doc(denied, 'lojas/matriz/produtos/estoque-legado');
  await adminDb.doc(existing.path).set({nome: 'Nome original', estoque: 2});
  await assertFails(updateDoc(existing, {imageUrl: 'https://example.test/foto.png'}));
  await assertFails(deleteDoc(existing));
  await assertSucceeds(updateDoc(existing, {estoque: 1, updatedAt: serverTimestamp()}));
});

test('legacy root catalogue remains public but has no client write path', async () => {
  await adminApp.firestore().doc('produtos/legacy').set({nome: 'Legado sem loja'});
  const publicDb = env.unauthenticatedContext().firestore();
  assert.equal((await getDocFromServer(doc(publicDb, 'produtos/legacy'))).data().nome, 'Legado sem loja');
  assert.equal((await getDocs(collection(publicDb, 'produtos'))).size, 1);

  for (const uid of ['denied', 'ownerDenied', 'garavelo', 'owner', 'global', 'inactive', 'customer', 'unknownRole', null]) {
    const {db} = await productSession(uid);
    const legacy = doc(db, 'produtos/legacy');
    await assertFails(setDoc(doc(db, 'produtos/new'), {nome: 'Novo', lojaId: 'matriz'}));
    await assertFails(updateDoc(legacy, {lojaId: 'matriz'}));
    await assertFails(deleteDoc(legacy));
    await assertFails(setDoc(doc(db, 'produtos/legacy/other/new'), {nome: 'Subcoleção'}));
  }
});

test('stock updates honor Orders and Suppliers permissions from the current profile', async () => {
  const adminDb = adminApp.firestore();
  for (const store of ['matriz', 'garavelo']) {
    await adminDb.doc('lojas/' + store + '/produtos/stock').set({estoque: 10});
    await adminDb.doc('lojas/' + store + '/estoque/stock').set({quantidade: 10});
  }
  const stockChange = {estoque: 8, updatedAt: serverTimestamp()};
  const {db: blocked} = await productSession('stockDenied');
  await assertFails(updateDoc(doc(blocked, 'lojas/matriz/produtos/stock'), stockChange));
  await assertFails(updateDoc(doc(blocked, 'lojas/matriz/estoque/stock'), {quantidade: 8}));
  await assertFails(setDoc(doc(blocked, 'lojas/matriz/kardex/blocked'), {delta: -2}));

  const {db: orders} = await productSession('ordersOnly');
  const orderBatch = firestore.writeBatch(orders);
  orderBatch.update(doc(orders, 'lojas/matriz/produtos/stock'), stockChange);
  orderBatch.set(doc(orders, 'lojas/matriz/pedidos/stock-sale'), {lojaId: 'matriz', status: 'Pendente'});
  await assertSucceeds(orderBatch.commit());
  await assertFails(updateDoc(doc(orders, 'lojas/matriz/produtos/stock'), {preco: 5}));

  const {db: suppliers} = await productSession('suppliersOnly');
  const receipt = firestore.writeBatch(suppliers);
  receipt.update(doc(suppliers, 'lojas/matriz/produtos/stock'), {estoque: 13, updatedAt: serverTimestamp()});
  receipt.update(doc(suppliers, 'lojas/matriz/estoque/stock'), {quantidade: 15, updatedAt: serverTimestamp()});
  receipt.set(doc(suppliers, 'lojas/matriz/kardex/receipt'), {delta: 5, referencia: 'fornecedor-sintetico'});
  await assertSucceeds(receipt.commit());
  await assertFails(updateDoc(doc(suppliers, 'lojas/garavelo/produtos/stock'), stockChange));
  await assertFails(updateDoc(doc(suppliers, 'lojas/garavelo/estoque/stock'), {quantidade: 13}));
  await adminDb.doc('customProfiles/suppliersOnly').update({'permissions.fornecedores': false});
  await assertFails(updateDoc(doc(suppliers, 'lojas/matriz/produtos/stock'), stockChange));
  await assertFails(updateDoc(doc(suppliers, 'lojas/matriz/estoque/stock'), {quantidade: 8}));
  assert.equal((await adminDb.doc('lojas/matriz/produtos/stock').get()).get('estoque'), 13);
});

test('legacy stock operators can complete the transaction only within their current permissions and store scope', async () => {
  const adminDb = adminApp.firestore();
  const stores = ['matriz', 'garavelo', 'new-store', 'locked'];
  for (const store of stores) {
    await adminDb.doc('lojas/' + store + '/produtos/legacy-stock').set({estoque: 10, preco: 5});
    await adminDb.doc('lojas/' + store + '/estoque/legacy-stock').set({quantidade: 10});
  }
  await adminDb.doc('customProfiles/gestora').set({permissions: {produtos: false, pedidos: true, fornecedores: false}});
  await adminDb.doc('customProfiles/proprietario').set({permissions: {produtos: true, pedidos: false, fornecedores: false}});
  await adminDb.doc('customProfiles/colaboradora').set({permissions: {produtos: false, pedidos: false, fornecedores: false}});

  function moveStock(db, store, movementId, delta) {
    const product = doc(db, 'lojas', store, 'produtos', 'legacy-stock');
    const stock = doc(db, 'lojas', store, 'estoque', 'legacy-stock');
    const movement = doc(db, 'lojas', store, 'kardex', movementId);
    return firestore.runTransaction(db, async transaction => {
      const [currentProduct, , existingMovement] = await Promise.all([
        transaction.get(product), transaction.get(stock), transaction.get(movement),
      ]);
      if (existingMovement.exists()) return;
      const before = currentProduct.get('estoque');
      transaction.update(product, {estoque: firestore.increment(delta), updatedAt: serverTimestamp()});
      transaction.update(stock, {quantidade: firestore.increment(delta), updatedAt: serverTimestamp()});
      transaction.set(movement, {
        produtoId: product.id, lojaId: store, delta, estoqueAnterior: before, estoquePosterior: before + delta,
      });
    });
  }

  async function checkStock(store, expected) {
    const storeRef = adminDb.collection('lojas').doc(store);
    const product = await storeRef.collection('produtos').doc('legacy-stock').get();
    const stock = await storeRef.collection('estoque').doc('legacy-stock').get();
    assert.equal(product.get('estoque'), expected);
    assert.equal(stock.get('quantidade'), expected);
  }

  const {db: manager} = await productSession('gestora');
  const {db: owner} = await productSession('proprietario');
  const {db: attendant} = await productSession('colaboradora');
  const {db: globalOwner} = await productSession('aliasGlobal');
  const {db: thirdStore} = await productSession('aliasNewStore');
  await assertSucceeds(moveStock(manager, 'garavelo', 'orders', -2));
  await assertSucceeds(moveStock(owner, 'matriz', 'products', 1));
  // Attendants retain the mandatory Suppliers capability from the CRM contract.
  await assertSucceeds(moveStock(attendant, 'matriz', 'suppliers', 4));
  await assertSucceeds(moveStock(attendant, 'matriz', 'suppliers', 4));
  await assertSucceeds(moveStock(globalOwner, 'new-store', 'global', 2));
  await assertSucceeds(moveStock(thirdStore, 'new-store', 'assigned', 3));
  const ledger = await adminDb.doc('lojas/matriz/kardex/suppliers').get();
  assert.equal(ledger.get('delta'), 4);
  assert.equal(ledger.get('estoqueAnterior'), 11);
  assert.equal(ledger.get('estoquePosterior'), 15);

  await assertFails(updateDoc(doc(manager, 'lojas/garavelo/produtos/legacy-stock'), {preco: 99}));
  await assertFails(moveStock(owner, 'garavelo', 'cross-store', 5));
  await assertFails(moveStock(thirdStore, 'matriz', 'cross-store', 5));
  await assertFails(moveStock(globalOwner, 'locked', 'locked', 5));
  await assertFails(setDoc(doc(globalOwner, 'lojas/missing/kardex/missing'), {delta: 5}));
  for (const uid of ['stockDenied', 'aliasInactive', 'unknownRole', 'customer', null]) {
    const {db} = await productSession(uid);
    const store = uid === 'aliasInactive' ? 'garavelo' : 'matriz';
    await assertFails(moveStock(db, store, 'denied', 5));
    await assertFails(setDoc(doc(db, 'lojas', store, 'kardex', 'denied'), {delta: 5}));
  }
  await adminDb.doc('customProfiles/gestora').update({'permissions.pedidos': false});
  await assertFails(moveStock(manager, 'garavelo', 'revoked', -2));
  await assertFails(updateDoc(doc(manager, 'lojas/garavelo/produtos/legacy-stock'), {estoque: 1}));

  const rejectedBatch = firestore.writeBatch(owner);
  rejectedBatch.update(doc(owner, 'lojas/matriz/produtos/legacy-stock'), {estoque: 1});
  rejectedBatch.update(doc(owner, 'lojas/matriz/estoque/legacy-stock'), {quantidade: 1});
  rejectedBatch.set(doc(owner, 'lojas/garavelo/kardex/cross-store'), {delta: -14});
  await assertFails(rejectedBatch.commit());
  await checkStock('garavelo', 8);
  await checkStock('matriz', 15);
  await checkStock('new-store', 15);
  await checkStock('locked', 10);
  for (const path of ['garavelo/revoked', 'garavelo/cross-store', 'matriz/cross-store', 'matriz/denied']) {
    const [store, movement] = path.split('/');
    assert.equal((await adminDb.doc('lojas/' + store + '/kardex/' + movement).get()).exists, false);
  }
});

test('Product logs require their product batch for canonical staff and remain append-only', async () => {
  const {createProductWriter} = await import(pathToFileURL(join(__dirname, '../crm/src/services/productWrites.mjs')).href);
  const {db, email} = await productSession('owner');
  const logs = collection(db, 'lojas/matriz/configuracoes/config/logs');
  const product = doc(db, 'lojas/matriz/produtos/logged');
  const standalone = doc(logs, 'standalone');
  const entry = {
    action: 'Novo item adicionado em produtos', productId: product.id, details: 'Criado',
    userEmail: email, timestamp: serverTimestamp(),
  };
  await assertFails(setDoc(standalone, entry));
  const {productId, ...withoutLink} = entry;
  await assertFails(setDoc(standalone, withoutLink));
  await assertFails(setDoc(doc(db, 'lojas/matriz/logs/legacy'), entry));
  await assertFails(setDoc(doc(db, 'lojas/matriz/configuracoes/other/logs/alternate'), withoutLink));
  const write = createProductWriter(firestore);
  await write(product, logs, 'create', {nome: 'Produto com log'}, email, 'Criado');
  const [savedLog] = (await getDocs(logs)).docs.filter(log => log.data().productId === productId);
  assert.ok(savedLog);
  await assertFails(updateDoc(savedLog.ref, {details: 'Alterado'}));
  await assertFails(deleteDoc(savedLog.ref));
  await assertFails(setDoc(standalone, entry));

  const invalidBatch = firestore.writeBatch(db);
  invalidBatch.update(product, {nome: 'Falha no lote'});
  invalidBatch.set(standalone, {...entry, action: 'Item atualizado em produtos', userEmail: 'other@example.test'});
  await assertFails(invalidBatch.commit());
  assert.equal((await getDocFromServer(product)).data().nome, 'Produto com log');
  await write(product, logs, 'update', {nome: 'Produto editado'}, email, 'Editado');
  await write(product, logs, 'delete', null, email, 'Excluído');
  assert.equal((await getDocFromServer(product)).exists(), false);

  for (const [index, action] of ['Item atualizado em contas_a_receber', 'Novo item adicionado em estoque',
    'Novo pedido criado com revalidação'].entries()) {
    await assertSucceeds(setDoc(doc(logs, 'other-' + index), {
      action, details: 'ID: fixture', userEmail: email, timestamp: serverTimestamp(),
    }));
  }
});
