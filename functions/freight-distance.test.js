const {test} = require('node:test');
const assert = require('node:assert/strict');
const {URL} = require('node:url');
const {resolveFreightDistance} = require('./freight-distance');
const config = {lat: -16, lng: -49};
const success = meters => ({ok: true, json: async () => ({status: 'OK',
  rows: [{elements: [{status: 'OK', distance: {value: meters}}]}]})});

test('segredo do runtime é lido na chamada sem precisar fornecer chave pelo payload', async () => {
  const previous = process.env.GOOGLE_MAPS_SERVER_API_KEY;
  try {
    process.env.GOOGLE_MAPS_SERVER_API_KEY = 'runtime-test-only';
    const distance = await resolveFreightDistance({provider: 'legacy', config, address: 'Rua de teste',
      fetch: async url => {
        assert.equal(new URL(url).searchParams.get('key'), 'runtime-test-only');
        return success(2000);
      }});
    assert.equal(distance, 2);
  } finally {
    if (previous === undefined) delete process.env.GOOGLE_MAPS_SERVER_API_KEY;
    else process.env.GOOGLE_MAPS_SERVER_API_KEY = previous;
  }
});

test('distância oficial usa origem da loja e endereço do pedido, sem distância/coordenadas do cliente', async () => {
  const requests = [];
  const distance = await resolveFreightDistance({provider: 'legacy', config, address: 'Rua X, 1 &origins=outro',
    apiKey: 'fake', distanceKm: 0, lat: 0, lng: 0,
    fetch: async url => {requests.push(new URL(url));return success(2000);}});
  assert.equal(distance, 2);
  assert.equal(requests[0].origin, 'https://maps.googleapis.com');
  assert.equal(requests[0].searchParams.get('origins'), '-16,-49');
  assert.equal(requests[0].searchParams.get('destinations'), 'Rua X, 1 &origins=outro');
  assert.equal(requests[0].searchParams.get('mode'), 'driving');
});

test('zero oficial é válido; não há fallback para valor ou distância do cliente', async () => {
  assert.equal(await resolveFreightDistance({provider: 'legacy', config, address: 'Rua X', apiKey: 'fake', fetch: async () => success(0)}), 0);
  for (const apiKey of [undefined, '']) {
    await assert.rejects(resolveFreightDistance({provider: 'legacy', config, address: 'Rua X', apiKey, fetch: async () => {throw Error('must not call');}}),
      error => error.httpStatus === 503);
  }
});

test('erro/timeout/provedor inválido falham fechados e não expõem chave ou URL', async () => {
  for (const response of [success(-1), success('2000'), {ok: false, json: async () => ({})},
    {ok: true, json: async () => ({status: 'REQUEST_DENIED'})}]) {
    await assert.rejects(resolveFreightDistance({provider: 'legacy', config, address: 'Rua X', apiKey: 'secret', fetch: async () => response}),
      error => error.httpStatus === 503 && !error.message.includes('secret'));
  }
  await assert.rejects(resolveFreightDistance({provider: 'legacy', config, address: 'Rua X', apiKey: 'secret',
    fetch: async () => {throw Error('https://example.test?key=secret');}}),
  error => error.httpStatus === 503 && !error.message.includes('secret'));
});

test('endereço ausente/múltiplos destinos e rota inexistente são rejeitados', async () => {
  for (const address of ['', null, 'Rua X|Rua Y', 'Rua X\nRua Y']) {
    await assert.rejects(resolveFreightDistance({provider: 'legacy', config, address, apiKey: 'fake'}), error => error.httpStatus === 409);
  }
  await assert.rejects(resolveFreightDistance({provider: 'legacy', config, address: 'Rua X', apiKey: 'fake',
    fetch: async () => ({ok: true, json: async () => ({status: 'OK', rows: [{elements: [{status: 'ZERO_RESULTS'}]}]})})}),
  error => error.httpStatus === 409);
});
const routeSuccess = meters => ({ok: true, json: async () => [
  {condition:'ROUTE_EXISTS', distanceMeters:meters, originIndex:0, destinationIndex:0, status:{}},
]});
const getCredentials = async () => ({token:'ephemeral-fixture', projectId:'demo-doceria-checkout'});

test('Routes usa ADC, SKU Essentials e endereço autoritativo em uma matriz 1x1', async () => {
  const distance = await resolveFreightDistance({provider:'routes', config, address:'  Praca sintetica  ',
    getCredentials, apiKey:'legacy-must-not-leak', distanceKm:999, lat:0, lng:0,
    fetch: async (url, req) => {
      assert.equal(url, 'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix');
      assert.equal(req.method, 'POST');
      assert.equal(req.redirect, 'error');
      assert.equal(req.headers.Authorization, 'Bearer ephemeral-fixture');
      assert.equal(req.headers['X-Goog-User-Project'], 'demo-doceria-checkout');
      assert.equal(req.headers['X-Goog-FieldMask'], 'originIndex,destinationIndex,status,condition,distanceMeters');
      assert.deepEqual(JSON.parse(req.body), {
        origins: [{waypoint:{location:{latLng:{latitude:-16,longitude:-49}}}}],
        destinations: [{waypoint:{address:'Praca sintetica'}}],
        travelMode:'DRIVE',routingPreference:'TRAFFIC_UNAWARE',languageCode:'pt-BR',regionCode:'BR',
      });
      assert.doesNotMatch(JSON.stringify(req), /legacy-must-not-leak/);
      return routeSuccess(2741);
    }});
  assert.equal(distance, 2.741);
});

test('Routes indisponivel ou sem rota nao usa Legacy, distancia do cliente ou mensagem do provedor', async () => {
  const fixtures = [
    [async()=>({ok:false}), 503],
    [async()=>routeSuccess(-1), 503],
    [async()=>routeSuccess('1000'), 503],
    [async()=>({ok:true,json:async()=>[{condition:'ROUTE_EXISTS',distanceMeters:1000,status:{code:13}}]}), 503],
    [async()=>({ok:true,json:async()=>[{condition:'ROUTE_EXISTS',destinationIndex:1,distanceMeters:1000}]}), 503],
    [async()=>({ok:true,json:async()=>[{condition:'ROUTE_NOT_FOUND'}]}), 409],
    [async()=>{throw Error('credential private fixture');}, 503],
  ];
  for (const [fetch, status] of fixtures) {
    let attempts=0;
    await assert.rejects(resolveFreightDistance({provider:'routes', config, address:'Endereco sintetico',
      getCredentials, apiKey:'explicit-legacy', distanceKm:7, fetch:async(...args)=>{attempts++;return fetch(...args);}}),
    error=>error.httpStatus===status && !error.message.includes('private fixture'));
    assert.equal(attempts,1);
  }
  await assert.rejects(resolveFreightDistance({provider:'unknown', config, address:'Endereco sintetico',
    fetch:async()=>assert.fail('Unexpected provider request')}),{code:'FREIGHT_UNAVAILABLE'});
});

test('compara distancias diferentes, piso, arredondamento e total sem mudar o contrato de entrega', async () => {
  const {quoteFreight,totalWithFreight}=require('./freight-core');
  const tariff={...config,valorPorKm:2,valorMinimoFrete:5};
  for(const [legacyMeters,routesMeters,legacyPrice,routesPrice] of [
    [0,0,5,5], [1200,1250,5,5], [2499,2506,5,5.01], [3140,3271,6.28,6.54], [10000,10200,20,20.4],
  ]) {
    const input={config:tariff,address:'Endereco sintetico'};
    const legacy=await resolveFreightDistance({...input,provider:'legacy',apiKey:'legacy-fixture',fetch:async()=>success(legacyMeters)});
    const routes=await resolveFreightDistance({...input,provider:'routes',getCredentials,fetch:async()=>routeSuccess(routesMeters)});
    const legacyQuote=quoteFreight({config:tariff,distanceKm:legacy});
    const routesQuote=quoteFreight({config:tariff,distanceKm:routes});
    assert.equal(legacyQuote.valorFrete,legacyPrice);
    assert.equal(routesQuote.valorFrete,routesPrice);
    assert.equal(totalWithFreight(100,routesQuote),100+routesPrice);
  }
  assert.equal(quoteFreight({config:tariff,pickup:true}).valorFrete,0);
  assert.equal(quoteFreight({config:{...tariff,freteACombinar:true}}).tipoFrete,'a_combinar');
});

test('valida o destino pela identidade do imóvel ou da rua declarada sem número', async () => {
  const {validateDeliveryDestination} = require('./freight-distance');
  const point = {lat:-16.1,lng:-49.2};
  const result = (placeId, type) => ({placeId, types:[type]});
  const check = (address, addressResult, pointResult) => validateDeliveryDestination({
    address, point, getCredentials, fetch: async (url, request) => {
      assert.equal(request.headers['X-Goog-User-Project'],'demo-doceria-checkout');
      assert.equal(request.headers.Authorization,'Bearer ephemeral-fixture');
      const hit = url.includes('/address/') ? addressResult : pointResult;
      return {ok:true,json:async()=>({results:[hit]})};
    },
  });
  const sameRoad = result('rua-fixture','route');
  const premise = result('imovel-fixture','premise');
  assert.deepEqual(await check('Rua sintética, 10',premise,premise),{address:'Rua sintética, 10',point});
  assert.deepEqual(await check('Rua sintética, S/N, Goiânia',sameRoad,sameRoad),{address:'Rua sintética, S/N, Goiânia',point});
  await assert.rejects(check('Rua sintética, 10',sameRoad,sameRoad),{code:'FREIGHT_INVALID'});
  await assert.rejects(check('Rua sintética, S/N, Goiânia',sameRoad,result('outra-rua','route')),{code:'FREIGHT_INVALID'});
});
