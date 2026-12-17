const test = require('node:test');
const assert = require('node:assert/strict');
const {createFiscalFunctions, validateFiscalNcm} = require('./fiscal');

class HttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const createHarness = () => {
  const documents = new Map();
  const collection = (path) => ({
    doc: (id) => ({
      path: `${path}/${id}`,
      collection: (name) => collection(`${path}/${id}/${name}`),
    }),
    get: async () => ({
      docs: [...documents.entries()]
        .filter(([key]) => key.startsWith(`${path}/`))
        .map(([key, value]) => ({id: key.slice(path.length + 1), get: (field) => value[field]})),
    }),
  });
  const db = {
    collection,
    runTransaction: async (callback) => {
      const writes = [];
      const transaction = {
        get: async (ref) => ({exists: documents.has(ref.path)}),
        create: (ref, value) => writes.push([ref.path, value]),
      };
      const result = await callback(transaction);
      writes.forEach(([path, value]) => {
        if (documents.has(path)) throw new HttpsError('already-exists', 'Documento já existe.');
        documents.set(path, value);
      });
      return result;
    },
  };
  const functions = createFiscalFunctions({
    admin: {firestore: {FieldValue: {serverTimestamp: () => 'server-time'}}},
    db,
    onCall: (handler) => handler,
    HttpsError,
    logger: {error: () => {}},
    verifyManagementAccess: async (uid) => {
      if (uid === 'contador') throw new HttpsError('permission-denied', 'Sem acesso de gestão.');
      return {role: 'gerente', stores: ['loja-1']};
    },
    verifyStoreReadAccess: async () => ({role: 'gerente', stores: ['loja-1']}),
    userHasAccessToStores: (stores, ids) => ids.every((id) => stores.includes(id)),
    STORE_ALL_KEY: '__all__',
  });
  const request = (uid, number, description) => ({
    auth: {uid},
    data: {lojaId: 'loja-1', number, description},
  });
  return {functions, request, documents};
};

test('validação exige oito dígitos e descrição útil', () => {
  assert.deepEqual(validateFiscalNcm('19059090', '  bolos  '), {number: '19059090', description: 'bolos'});
  for (const number of ['1905909', '190590900', '19059A90']) {
    assert.throws(() => validateFiscalNcm(number, 'bolos'), /8 dígitos numéricos/);
  }
  assert.throws(() => validateFiscalNcm('19059090', '   '), /descrição/);
});

test('catálogo persiste os três NCMs existentes e expõe novo cadastro nas próximas leituras', async () => {
  const {functions, request, documents} = createHarness();
  const initial = await functions.fiscalListNcms(request('gerente'));
  assert.deepEqual(initial.ncms.map((item) => item.number), ['17049090', '18069000', '19059090']);
  const created = await functions.fiscalCreateNcm(request('gerente', '21069090', '  preparações alimentícias  '));
  assert.deepEqual(created.ncm, {number: '21069090', description: 'preparações alimentícias'});
  assert.equal(documents.get('lojas/loja-1/fiscalNcms/21069090').number, '21069090');
  const nextRead = await functions.fiscalListNcms(request('gerente'));
  assert.ok(nextRead.ncms.some((item) => item.number === '21069090'));
  assert.equal(nextRead.ncms.length, 4);
});

test('cadastro recusa duplicata e usuário sem permissão fiscal de escrita', async () => {
  const {functions, request} = createHarness();
  await functions.fiscalListNcms(request('gerente'));
  await assert.rejects(functions.fiscalCreateNcm(request('gerente', '19059090', 'outra descrição')), {code: 'already-exists'});
  await assert.rejects(functions.fiscalCreateNcm(request('contador', '21069090', 'outro')), {code: 'permission-denied'});
});
