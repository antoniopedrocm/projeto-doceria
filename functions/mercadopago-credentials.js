const {createHash} = require('node:crypto');

const DEV_PROJECT = 'crmdoceria-9959e';
const STORES = Object.freeze({
  'ana-guimaraes-doceria-matriz': 'mercadopago-checkout-test-matriz',
  'ana-guimaraes-doceria-garavelo': 'mercadopago-checkout-test-garavelo',
});
const numericId = value => (typeof value === 'string' || Number.isSafeInteger(value)) &&
  /^[1-9][0-9]{0,19}$/.test(String(value));
const secretVersion = value => typeof value === 'string' && /^[1-9][0-9]{0,9}$/.test(value);
const credentialError = code => Object.assign(new Error('Mercado Pago indisponível para esta loja.'), {code, httpStatus:503});
const supportedStore = store => typeof store === 'string' && Object.hasOwn(STORES, store);
const collectorRef = (db,collectorId) => db.doc('checkoutPayments/_mercadopago/collectors/' +
  createHash('sha256').update(collectorId).digest('hex'));

function createMercadoPagoCredentials({projectId, client, now = Date.now}) {
  const cache = new Map();
  async function read(storeId, version = 'latest') {
    if (projectId !== DEV_PROJECT || !supportedStore(storeId) || (version !== 'latest' && !secretVersion(version))) {
      throw credentialError('MP_UNAVAILABLE');
    }
    const resource = 'projects/' + DEV_PROJECT + '/secrets/' + STORES[storeId] + '/versions/';
    const cached = cache.get(resource + version);
    if (cached?.until > now()) return cached.value;
    let record;
    try {
      client ||= new (require('@google-cloud/secret-manager').SecretManagerServiceClient)();
      [record] = await client.accessSecretVersion({name:resource + version}, {timeout:5000,retry:null});
    } catch (error) {
      throw credentialError(error.code === 5 ? 'MP_SECRET_MISSING' : 'MP_SECRET_UNAVAILABLE');
    }
    const prefix = new RegExp('^projects/(?:[0-9]+|'+DEV_PROJECT+')/secrets/'+STORES[storeId]+'/versions/([1-9][0-9]{0,9})$');
    const actualVersion = prefix.exec(record.name || '')?.[1];
    let config;
    try {
      if (!record.payload?.data || record.payload.data.length > 4096) throw new Error();
      config = JSON.parse(Buffer.from(record.payload.data).toString('utf8'));
    } catch {
      throw credentialError('MP_CONFIG_INVALID');
    }
    if (!secretVersion(actualVersion) || (version !== 'latest' && actualVersion !== version) ||
        config?.storeId !== storeId || config.environment !== 'test') throw credentialError('MP_CONFIG_INVALID');
    if (!config.accessToken || !config.webhookSecret || !config.collectorId || !config.applicationId) {
      throw credentialError('MP_CONFIG_INCOMPLETE');
    }
    if (typeof config.accessToken !== 'string' || !/^APP_USR-[A-Za-z0-9_-]{12,512}$/.test(config.accessToken) ||
        typeof config.webhookSecret !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(config.webhookSecret) ||
        !numericId(config.collectorId) || !numericId(config.applicationId)) throw credentialError('MP_CONFIG_INVALID');
    const value = {accessToken:config.accessToken, webhookSecret:config.webhookSecret,
      collectorId:String(config.collectorId), applicationId:String(config.applicationId), version:actualVersion};
    if (cache.size >= 32) cache.clear();
    cache.set(resource + version, {value, until:now() + 15000});
    return value;
  }

  async function forNewPayment(storeId) {
    const otherStore = Object.keys(STORES).find(store => store !== storeId);
    const current = await read(storeId);
    const other = await read(otherStore).catch(error => {
      if (['MP_SECRET_MISSING','MP_CONFIG_INCOMPLETE','MP_CONFIG_INVALID'].includes(error.code)) return null;
      throw error;
    });
    if (other && ['accessToken','webhookSecret','collectorId','applicationId'].some(key => current[key] === other[key])) {
      throw credentialError('MP_ACCOUNTS_NOT_ISOLATED');
    }
    return current;
  }
  return {read, forNewPayment};
}

module.exports = {DEV_PROJECT, STORES, numericId, secretVersion, supportedStore, collectorRef, createMercadoPagoCredentials};
