'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {validateDeliveryDestination} = require('./freight-distance');

const point = {lat: -16.125, lng: -49.25};
const numeral = '1855';
const targetId = 'fixture-target';
const address = 'Rua Modelo, 1855, Bairro Exemplo, Cidade Exemplo';
const mask = 'results.placeId,results.types,results.granularity,results.addressComponents';
const getCredentials = async () => ({token: 'test-only', projectId: 'demo-freight'});
const component = (type, longText, shortText = longText) => ({types: [type], longText, shortText});

function premise({id = targetId, number = numeral, street = 'Rua Modelo', precision = 'ROOFTOP',
  type = ['street_address', 'premise'], city = 'Cidade Exemplo', region = 'GO', country = 'BR',
  zip = '74000-000'} = {}) {
  return {placeId: id, types: type, granularity: precision, addressComponents: [
    component('street_number', number), component('route', street),
    component('administrative_area_level_2', city),
    component('administrative_area_level_1', region), component('country', country),
    component('postal_code', zip),
  ]};
}

// Structural replay of the controlled observations, not a Google response
// capture. Names, coordinates and place IDs below are synthetic.
function replay({direct = [premise()], primary = premise(),
  others = [
    premise({id: 'fixture-neighbor-1', number: '1859', type: ['subpremise']}),
    premise({id: 'fixture-neighbor-2', number: '1820', street: 'Rua Secundária'}),
    premise({id: 'fixture-neighbor-3', number: '1870', street: 'Avenida Terceira', precision: 'RANGE_INTERPOLATED'}),
  ], reverse = [primary, ...others, ...Array.from({length:12}, (_, i) =>
    ({placeId:'fixture-non-premise-' + i, types:['route','locality'].slice(i%2, i%2+1)}))],
  rawAddress = address} = {}) {
  const requests = [];
  const fetch = async (input, options) => {
    const url = new URL(input);
    const match = /^\/v4\/geocode\/(address|location)\//u.exec(url.pathname);
    assert.equal(url.origin, 'https://geocode.googleapis.com');
    assert.ok(match, 'Geocoding only: Routes must not be invoked by validation');
    requests.push({kind: match[1], mask: options.headers['X-Goog-FieldMask']});
    return {ok:true,json: async () => ({results: match[1] === 'address' ? direct : reverse})};
  };
  return {
    requests,
    check: () => validateDeliveryDestination({address: rawAddress, point, getCredentials, fetch}),
  };
}

const invalid = {code:'FREIGHT_INVALID',httpStatus:409};

test('numerado: aceita reprodução com 16 hits e único primário ROOFTOP exato entre quatro imóveis', async () => {
  const {check, requests} = replay();
  assert.deepEqual(await check(), {address, point});
  assert.deepEqual(requests,[{kind:'address',mask},{kind:'location',mask}]);
});

test('o primeiro elegível precisa coincidir; interseção só depois não basta', async () => {
  const neighbor = premise({id:'fixture-neighbor',number:'1859'});
  await assert.rejects(replay({reverse:[{types:['locality']},neighbor,premise()]}).check(),invalid);
});

test('qualquer vizinho sem número, com número repetido ou sem ID bloqueia o fallback', async () => {
  const noNumber = premise({id:'fixture-neighbor',number:'1859'});
  noNumber.addressComponents = noNumber.addressComponents.filter(c => !c.types.includes('street_number'));
  for (const neighbor of [
    noNumber,
    premise({id:'fixture-neighbor',number:'1855'}),
    premise({id:'fixture-neighbor',number:'01855',street:'Outra Rua'}),
    premise({id:'fixture-neighbor',number:'1855A'}),
    premise({id:'',number:'1859'}),
    premise({id:targetId,number:'1859'}),
    {...premise({id:'fixture-neighbor',number:'1859'}), addressComponents:[
      component('street_number','1859'),component('street_number','1855'),
    ]},
  ]) {
    await assert.rejects(replay({others:[neighbor, premise({id:'fixture-third',number:'1881'})]}).check(),invalid);
  }
});

test('busca direta com mais de um elegível não é usada no fallback', async () => {
  for (const second of [premise({id:'fixture-forward-other',number:'1859'}),premise()]) {
    await assert.rejects(replay({direct:[premise(),second]}).check(),invalid);
  }
});

test('somente street_address ROOFTOP, sem subpremise, nos dois primários', async () => {
  for(const change of [
    {precision:'RANGE_INTERPOLATED'}, {precision:'APPROXIMATE'}, {precision:''},
    {type:['premise']}, {type:['street_address','subpremise']},
  ]) {
    await assert.rejects(replay({direct:[premise(change)]}).check(),invalid);
    await assert.rejects(replay({primary:premise(change)}).check(),invalid);
  }
});

test('assinatura postal completa coincide: rua, número, município, UF, país e CEP', async () => {
  for (const primary of [
    premise({street:'Rua Diferente'}),premise({number:'1859'}),premise({city:'Outra Cidade'}),
    premise({region:'MG'}),premise({country:'US'}),premise({zip:'74000-009'}),
    premise({street:''}),premise({number:''}),premise({city:''}),
    premise({region:''}),premise({country:''}),premise({zip:''}),
    premise({street:'Revisão da Rua Modelo'}),
  ]) await assert.rejects(replay({primary}).check(),invalid);
});

test('formatação neutra não muda o mesmo endereço brasileiro', async () => {
  const direct = [premise({street:'Rua São Modelo'})];
  const primary = premise({street:' RUA  SA\u0303O MODELO ', zip:'74000000'});
  const rawAddress = 'Rua Sa\u0303o Modelo, 1855, Bairro Exemplo, Cidade Exemplo';
  assert.deepEqual(await replay({direct,primary,rawAddress}).check(),{address:rawAddress, point});
});

test('mesmo ID e endereço do Google não podem substituir rua ou número escolhidos', async () => {
  for (const rawAddress of [
    'Rua Diferente, 1855, Bairro Exemplo, Cidade Exemplo',
    'Rua Modelo, 1856, Bairro Exemplo, Cidade Exemplo',
    'Rua Modelo, 1855A, Bairro Exemplo, Cidade Exemplo',
    'Rua Modelo, 1855 - 1856, Bairro Exemplo, Cidade Exemplo',
  ]) await assert.rejects(replay({rawAddress}).check(),invalid);
});

test('o caminho estrito anterior segue independente dos metadados do fallback', async () => {
  const hit={types:['premise'],placeId:targetId};
  assert.deepEqual(await replay({direct:[hit],reverse:[hit,hit]}).check(),{address,point});
});

test('S/N mantém identificação estrita da via, sem fallback de imóvel ou vias alternativas', async () => {
  const roadAddress='Rua Modelo, S/N, Bairro Exemplo, Cidade Exemplo';
  const route={types:['route'],placeId:'fixture-road'};
  assert.deepEqual(await replay({rawAddress:roadAddress,direct:[route],reverse:[route,premise()]}).check(),
    {address:roadAddress,point});
  await assert.rejects(replay({rawAddress:roadAddress,direct:[route],reverse:[
    route,{types:['route'],placeId:'fixture-other-road'},premise(),
  ]}).check(),invalid);
  await assert.rejects(replay({rawAddress:roadAddress}).check(),invalid);
});
