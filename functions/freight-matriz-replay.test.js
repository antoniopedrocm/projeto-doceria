'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {resolveFreightDistance, validateDeliveryDestination} = require('./freight-distance');
const {quoteFreight, validateFreightCoordinates} = require('./freight-core');

// Synthetic identities/locations and an injected transport only. No real
// Google response from the Matriz retest is available for replay in this file.
const point = {lat: -16.125, lng: -49.25};
const address = 'Rua Modelo, 18, Bairro Exemplo, Cidade Exemplo';
const cartToken = 'test-checkout-context';
const config = {lat: -16.1, lng: -49.2, valorPorKm: 2, valorMinimoFrete: 4};
const address18 = 'synthetic-place-premises-18';
const address20 = 'synthetic-place-premises-20';
const parallel18 = 'synthetic-place-premises-alias-18';
const primaryRoad = 'synthetic-place-road-main';
const hit = (placeId, type) => ({placeId, types: [type]});
const getCredentials = async () => ({token: 'injected-test-only', projectId: 'demo-checkout-fixture'});

function stubGoogle({forward, reverse, matrix = {distanceMeters: 3500, condition: 'ROUTE_EXISTS'}}) {
  const events = [];
  const fetch = async (url, options) => {
    const target = new URL(url);
    if (target.origin === 'https://geocode.googleapis.com') {
      const [, direction, value] = /^\/v4\/geocode\/(address|location)\/(.+)$/.exec(target.pathname) || [];
      events.push({kind: direction || 'wrong-v4-path', value: value && decodeURIComponent(value),
        language: target.searchParams.get('languageCode'), region: target.searchParams.get('regionCode'),
        mask: options.headers['X-Goog-FieldMask'], method: options.method || 'GET'});
      return {ok: true, json: async () => ({results: direction === 'address' ? forward : reverse})};
    }
    if (target.origin === 'https://routes.googleapis.com' &&
        target.pathname === '/distanceMatrix/v2:computeRouteMatrix') {
      events.push({kind: 'matrix', destination: JSON.parse(options.body).destinations[0].waypoint});
      return {ok: true, json: async () => [matrix]};
    }
    throw new Error('unexpected target in offline replay');
  };
  const verify = (params = {address, point}) => validateDeliveryDestination({...params, getCredentials, fetch});
  return {events, fetch, verify};
}

function loadFreightHandler(provider) {
  // Use the exact HTTP handler plus its destination selection function without
  // loading the Firebase entrypoint, database, auth, or network clients.
  const text = fs.readFileSync(require.resolve('./index.js'), 'utf8');
  const routeStart = text.indexOf('app.post("/frete/calcular"');
  const routeEnd = text.indexOf('\n});', routeStart);
  const pointStart = text.indexOf('function checkoutFreightPoint(');
  const pointEnd = text.indexOf('\n}', pointStart);
  assert.ok(routeStart >= 0 && routeEnd > routeStart && pointStart >= 0 && pointEnd > pointStart);
  let handler;
  let received;
  const env = {
    app: {post: (path, f) => {assert.equal(path, '/frete/calcular'); handler = f;}},
    requireStoreId: () => 'fixture-matriz',
    db: null,
    checkoutAddresses: {resolve: async () => {assert.fail('not a saved-address test');}},
    checkoutIdentities: {read: async (token, storeId) => {
      received = {token, storeId};
      if (token !== cartToken) throw Object.assign(new Error('checkout identity not accepted'), {httpStatus: 401});
    }},
    loadStoreFreightConfig: async () => config,
    validateDeliveryDestination: provider.verify,
    resolveFreightDistance: args => resolveFreightDistance({...args, provider: 'routes', getCredentials, fetch: provider.fetch}),
    quoteFreight, validateFreightCoordinates,
    logger: {error() {}},
  };
  vm.runInNewContext(text.slice(pointStart, pointEnd + 2) + '\n' + text.slice(routeStart, routeEnd + 4), env);
  return async body => {
    const result = {};
    const res = {
      status(status) {result.httpStatus = status; return res;},
      json(data) {result.data = JSON.parse(JSON.stringify(data));},
    };
    await handler({body}, res);
    return {...result, identity: received};
  };
}

test('v4 usa rotas e field mask documentados; aceite vincula o pino exato à matriz de frete', async () => {
  const provider = stubGoogle({
    forward: [hit(address18, 'street_address')],
    reverse: [hit(address18, 'premise'), hit(primaryRoad, 'route'), hit('synthetic-city', 'locality')],
  });
  const {verifiedQuoteRequest} = await import('../crm/public/checkout-delivery-destination.mjs');
  const result = await loadFreightHandler(provider)(verifiedQuoteRequest(address, point, cartToken));
  assert.equal(result.httpStatus, 200);
  assert.equal(result.data.valorFrete, 7);
  assert.deepEqual(result.identity, {token: cartToken, storeId: 'fixture-matriz'});
  assert.deepEqual(provider.events, [
    {kind: 'address', value: address, language: 'pt-BR', region: 'BR', mask: 'results.placeId,results.types,results.granularity,results.addressComponents', method: 'GET'},
    {kind: 'location', value: '-16.125,-49.25', language: 'pt-BR', region: 'BR', mask: 'results.placeId,results.types,results.granularity,results.addressComponents', method: 'GET'},
    {kind: 'matrix', destination: {location: {latLng: {latitude: point.lat, longitude: point.lng}}}},
  ]);
});

test('duplicatas de mesmo ID passam: o filtro ignora ruído não elegível', async () => {
  const provider = stubGoogle({
    forward: [hit(address18, 'street_address'), hit(address18, 'premise')],
    reverse: [hit('synthetic-unrelated-poi', 'point_of_interest'), hit(address18, 'street_address'), hit(address18, 'subpremise')],
  });
  assert.deepEqual(await provider.verify(), {address, point});
});

test('dois IDs elegíveis bloqueiam mesmo ao compartilhar componentes de endereço no fixture', async () => {
  // The mock mirrors a possible v4-shaped result, not a captured Google case.
  // Current production mask excludes these components, so the selection is
  // solely by placeId/types; common IDs do not prove that another hit is safe.
  const sameParts = [{longText: '18', types: ['street_number']}, {longText: 'Rua Modelo', types: ['route']}];
  const precise = (id, type) => ({...hit(id, type), addressComponents: sameParts, granularity: 'ROOFTOP'});
  for (const [forward, reverse] of [
    [[precise(address18, 'street_address')], [precise(address18, 'street_address'), precise(parallel18, 'subpremise')]],
    [[precise(address18, 'street_address'), precise(parallel18, 'subpremise')], [precise(address18, 'street_address')]],
  ]) {
    const provider = stubGoogle({forward, reverse});
    await assert.rejects(provider.verify(), {code: 'FREIGHT_INVALID', httpStatus: 409});
    assert.deepEqual(provider.events.map(({kind}) => kind), ['address', 'location']);
  }
});

test('vizinho com outro número e mesmo logradouro não passa no checkout', async () => {
  const provider = stubGoogle({forward: [hit(address18, 'street_address')],
    reverse: [hit(address20, 'street_address'), hit(primaryRoad, 'route')]});
  const {verifiedQuoteRequest} = await import('../crm/public/checkout-delivery-destination.mjs');
  const result = await loadFreightHandler(provider)(verifiedQuoteRequest(address, point, cartToken));
  assert.equal(result.httpStatus, 409);
  assert.deepEqual(provider.events.map(({kind}) => kind), ['address', 'location']);
});

test('resultado só de via é válido apenas no modo explicitamente sem número e na mesma via', async () => {
  const unnumbered = 'Rua Modelo, S/N, Bairro Exemplo, Cidade Exemplo';
  const provider = stubGoogle({forward: [hit(primaryRoad, 'route')], reverse: [hit(primaryRoad, 'route')]});
  assert.deepEqual(await provider.verify({address: unnumbered, point}), {address: unnumbered, point});
  await assert.rejects(provider.verify(), {code: 'FREIGHT_INVALID'});
  const otherRoad = stubGoogle({forward: [hit(primaryRoad, 'route')], reverse: [hit('synthetic-other-road', 'route')]});
  await assert.rejects(otherRoad.verify({address: unnumbered, point}), {code: 'FREIGHT_INVALID'});
});

test('resposta v3 ou resultado sem tipos não é interpretado como destino v4 confirmado', async () => {
  for (const reverse of [
    [{place_id: address18, types: ['street_address']}],
    [{placeId: address18}],
  ]) {
    const provider = stubGoogle({forward: [hit(address18, 'street_address')], reverse});
    await assert.rejects(provider.verify(), {code: 'FREIGHT_INVALID'});
  }
});

test('formatter atual envia referência/apelido operacionais ao Geocoding de endereço', async () => {
  // Characterization, not simulated proof that Google actually rejected these
  // fields in the last retest. Postal input is a separate provider contract:
  // https://developers.google.com/maps/documentation/geocoding/geocoding
  const {buildGuestDeliveryAddress, verifiedQuoteRequest} = await import('../crm/public/checkout-delivery-destination.mjs');
  const formatted = buildGuestDeliveryAddress({street: 'Rua Modelo', number: '18',
    neighborhood: 'Bairro Exemplo', city: 'Cidade Exemplo', zip: '00000000',
    reference: 'Referência sintética sem valor postal', nickname: 'Apelido sintético'});
  const provider = stubGoogle({forward: [], reverse: [hit(address18, 'street_address')]});
  await loadFreightHandler(provider)(verifiedQuoteRequest(formatted, point, cartToken));
  assert.equal(provider.events[0].value, formatted);
  assert.match(provider.events[0].value, /Ref: Referência sintética sem valor postal/);
  assert.match(provider.events[0].value, /\(Apelido sintético\)$/);
});

test('cotação sem vínculo de identidade não chama Google; prévia só por coordenada não certifica frete final', async () => {
  const provider = stubGoogle({forward: [], reverse: []});
  const handler = loadFreightHandler(provider);
  const denied = await handler({clienteEndereco: address, deliveryPoint: point}); // no accepted identity
  assert.equal(denied.httpStatus, 401);
  assert.deepEqual(provider.events, []);
  const indicative = await handler({deliveryPoint: point});
  assert.equal(indicative.httpStatus, 200);
  assert.deepEqual(provider.events.map(({kind}) => kind), ['matrix']);
});

test('mesmo 409 público ocorre na divergência geográfica e na ausência de rota', async () => {
  const nonMatching = stubGoogle({forward: [hit(address18, 'street_address')], reverse: [hit(address20, 'street_address')]});
  const noRoute = stubGoogle({forward: [hit(address18, 'street_address')], reverse: [hit(address18, 'street_address')],
    matrix: {condition: 'ROUTE_NOT_FOUND', status: {code: 5}}});
  const body = {clienteEndereco: address, deliveryPoint: point, checkoutIdentityToken: cartToken};
  const blockedAtGeo = await loadFreightHandler(nonMatching)(body);
  const blockedAtRoutes = await loadFreightHandler(noRoute)(body);
  assert.deepEqual(blockedAtGeo, blockedAtRoutes);
  assert.equal(blockedAtGeo.httpStatus, 409);
  assert.equal(Object.hasOwn(blockedAtGeo.data, 'code'), false);
  assert.deepEqual(nonMatching.events.map(({kind}) => kind), ['address', 'location']);
  assert.deepEqual(noRoute.events.map(({kind}) => kind), ['address', 'location', 'matrix']);
});
