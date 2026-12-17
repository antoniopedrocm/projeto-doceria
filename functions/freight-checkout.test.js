const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('./freight-core');
const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');

const checkout = async ({storeId, configs, distance = 2, serverDistance = 2, pickup = false, claimedFreight = 4.52}) => {
  const reads = [];
  const writes = [];
  const hashForPrivacy = (value) => crypto.createHash('sha256').update(value).digest('hex');
  const confirmationPath = 'checkoutPayments/_confirmations/orders/' +
    hashForPrivacy('guest:fixture-context:'+storeId+':freight-order-fixture');
  let handler;
  const ref = (name) => ({path: name, id: name.split('/').pop(),
    collection: (id) => collection(`${name}/${id}`)});
  const collection = (name) => ({doc: (id = 'saved-order') => ref(`${name}/${id}`)});
  const db = {doc: ref, collection,
    runTransaction: (fn) => fn({
      get: async (r) => {
        if (r.path !== confirmationPath) reads.push(r.path);
        const data = r.path.endsWith('/produtos/p1') ? {nome: 'Bolo', preco: 59.4, estoque: 10} : configs[r.path];
        return {exists: !!data, data: () => data};
      },
      set: (r, data) => writes.push({path: r.path, data}),
      create: (r, data) => writes.push({path: r.path, data}),
      update: (r, data) => writes.push({path: r.path, data}),
    }),
  };
  const context = { ...core, assertFulfillment:require('./store-config').assertFulfillment, resolveFreightDistance: async () => serverDistance,
    CHECKOUT_MODES:require('./checkout-identity').MODES,
    checkoutIdentities: {read: async () => ({mode:'guest',revision:1}), ref: () => ({id:'fixture-context'})},
    normalizeCustomerPhone: (value) => ({national:value}),
    crypto, hashForPrivacy,
    buildCheckoutWhatsApp: require('./whatsapp-checkout').buildCheckoutWhatsApp, db, app: {post: (_url, fn) => { handler = fn; }},
    requireStoreId: () => storeId,
    getStoreConfigDoc: (id) => ref(`lojas/${id}/configuracoes/config`),
    assertStoreOpen: () => undefined,
    createHttpError: (status, message, code) => Object.assign(new Error(message), {httpStatus: status, code}),
    admin: {firestore: {FieldValue: {serverTimestamp: () => 'timestamp'}}},
    FieldValue: {serverTimestamp: () => 'timestamp'},
    logger: {error: () => undefined},
  };
  const helper = source.slice(source.indexOf('const quoteOrderFreight ='), source.indexOf('// Rota para criar um novo pedido'));
  const route = source.slice(source.indexOf('app.post("/checkout/confirmar"'), source.indexOf('// Rota para calcular frete'));
  vm.runInNewContext(helper + '\n' + route, context);
  let status;
  let body;
  const res = {status: (s) => { status = s; return res; }, json: (b) => { body = b; return res; }};
  await handler({headers: {}, body: {checkoutIdentityToken:'fixture-context',idempotencyKey:'freight-order-fixture',
    pagamento:{mode:'AGREED_LATER',forma:'A combinar'},
    cliente: {nome: 'Teste', telefone: '62999999999', endereco: pickup ? 'Retirar na Loja' : 'Rua teste'},
    itens: [{produtoId: 'p1', quantity: 1, preco: 59.4}], subtotal: 59.4, distanciaFreteKm: distance, valorFrete: claimedFreight}}, res);
  return {status, body, reads, writes, confirmationPath};
};

const configs = {
  'lojas/matriz': {nome:'Matriz'},
  'lojas/garavelo': {nome:'Garavelo'},
  'lojas/matriz/configuracoes/config': {frete: {lat: -16.6, lng: -49.3, valorPorKm: 2.26, valorMinimoFrete: 0}},
  'lojas/garavelo/configuracoes/config': {frete: {lat: -16.7, lng: -49.4, valorPorKm: 3, valorMinimoFrete: 8, freteACombinar: true}},
};

test('checkout real usa a loja, grava snapshot e responde o total salvo (63,92)', async () => {
  const result = await checkout({storeId: 'matriz', configs});
  assert.equal(result.status, 200);
  assert.equal(result.body.valorFrete, 4.52);
  assert.equal(result.body.total, 63.92);
  const saved = result.writes.find((w) => w.path.includes('/pedidos/')).data;
  assert.equal(saved.total, result.body.total);
  assert.equal(saved.freteConfiguracao.lojaId, 'matriz');
  assert.equal(saved.distanciaFreteKm, 2);
  const confirmation = result.writes.find((w) => w.path === result.confirmationPath).data;
  assert.equal(confirmation.response.valorFrete, result.body.valorFrete);
  assert.equal(confirmation.storeId, 'matriz');
  assert.ok(result.reads.every((p) => (p === 'lojas/matriz' || p.startsWith('lojas/matriz/'))));
});

test('a combinar mantém 59,40 e snapshot após mudança da configuração', async () => {
  const local = structuredClone(configs);
  const result = await checkout({storeId: 'garavelo', configs: local, distance: null});
  assert.equal(result.status, 200);
  const saved = result.writes.find((w) => w.path.includes('/pedidos/')).data;
  assert.equal(saved.freteACombinar, true);
  assert.equal(saved.tipoFrete, 'a_combinar');
  assert.equal(saved.total, 59.4);
  assert.equal(saved.valorFrete, 0);
  local['lojas/garavelo/configuracoes/config'].frete.freteACombinar = false;
  assert.equal(saved.freteACombinar, true);
  assert.equal(result.body.total, saved.total);
  assert.ok(result.reads.every((p) => (p === 'lojas/garavelo' || p.startsWith('lojas/garavelo/'))));
});

test('origem inválida impede salvar pedido e movimentar estoque', async () => {
  const invalid = structuredClone(configs);
  invalid['lojas/matriz/configuracoes/config'].frete.lng = -4932489499913069;
  const result = await checkout({storeId: 'matriz', configs: invalid});
  assert.equal(result.status, 400);
  assert.match(result.body.message, /Coordenadas da loja inválidas/);
  assert.equal(result.writes.length, 0);
});

test('retirada não depende de configuração de entrega', async () => {
  const result = await checkout({storeId: 'matriz', configs: {'lojas/matriz':{nome:'Matriz'}}, pickup: true});
  assert.equal(result.status, 200);
  assert.equal(result.body.tipoFrete, 'retirada');
  assert.equal(result.body.total, 59.4);
});

test('leitura legada é isolada e não migra documentos', async () => {
  const reads = [];
  const config = await core.loadStoreFreightConfig({storeId: 'matriz', db: {doc: (p) => p}, primaryData: {horarios: {}},
    read: async (p) => { reads.push(p); return {exists: true, data: () => ({valorPorKm: 2, lat: -16, lng: -49})}; },
  });
  assert.equal(config.valorPorKm, 2);
  assert.deepEqual(reads, ['lojas/matriz/configuracoes/frete']);
});

test('frete inferior/zero e distância adulterada são rejeitados antes de qualquer escrita', async () => {
  for (const attack of [{claimedFreight: 0}, {claimedFreight: 1}, {claimedFreight: 999},
    {distance: 0}, {distance: 6}, {claimedFreight: false}]) {
    const result = await checkout({storeId: 'matriz', configs, ...attack});
    assert.equal(result.status, 409, JSON.stringify(attack));
    assert.equal(result.writes.length, 0);
  }
});

test('configuração de outra loja não permite confirmar frete sem configuração da loja solicitada', async () => {
  const result = await checkout({storeId: 'matriz', configs: {'lojas/matriz':{nome:'Matriz'},'lojas/garavelo/configuracoes/config': configs['lojas/garavelo/configuracoes/config']}});
  assert.equal(result.status, 400);
  assert.equal(result.writes.length, 0);
  assert.ok(result.reads.every(p => (p === 'lojas/matriz' || p.startsWith('lojas/matriz/'))));
});

test('zero legítimo é calculado pela configuração da própria loja', async () => {
  const local = structuredClone(configs);
  local['lojas/matriz/configuracoes/config'].frete.valorPorKm = 0;
  const result = await checkout({storeId: 'matriz', configs: local, claimedFreight: 0});
  assert.equal(result.status, 200);
  assert.equal(result.body.valorFrete, 0);
  assert.equal(result.body.total, 59.4);
});

 test('loja V1 não herda mínimo legado dentro da transação de checkout', async () => {
  const storeId='loja-futura-teste';
  const local={
    ['lojas/'+storeId]:{nome:'Fixture',storeConfigVersion:1,ativo:true},
    ['lojas/'+storeId+'/configuracoes/config']:{frete:{lat:-16,lng:-49,valorPorKm:2}},
    ['lojas/'+storeId+'/configuracoes/storefront']:{schemaVersion:1,catalog:{enabled:true,category:'Delivery'},delivery:{enabled:true},pickup:{enabled:true}},
  };
  const result=await checkout({storeId,configs:local});
  assert.equal(result.status,400);assert.equal(result.writes.length,0);
  assert.ok(result.reads.every(p=>p==='lojas/'+storeId || p.startsWith('lojas/'+storeId+'/')));
 });
