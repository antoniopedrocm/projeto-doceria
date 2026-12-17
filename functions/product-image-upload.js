const {randomUUID} = require('node:crypto');
const {getDownloadURL} = require('firebase-admin/storage');
const {directoryStoreScope} = require('./staff-customer-directory');
const {normalizeRole} = require('./staff-role');
const {isUserActive} = require('./user-status-core');

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_BASE64_LENGTH = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
const FORMATS = {
  'image/jpeg': ['jpg', bytes => bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))],
  'image/png': ['png', bytes => bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'],
  'image/gif': ['gif', bytes => ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))],
  'image/webp': ['webp', bytes => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'],
  'image/bmp': ['bmp', bytes => bytes.toString('ascii', 0, 2) === 'BM'],
  'image/tiff': ['tiff', bytes => ['49492a00', '4d4d002a'].includes(bytes.subarray(0, 4).toString('hex'))],
  'image/x-icon': ['ico', bytes => bytes.subarray(0, 4).toString('hex') === '00000100'],
  'image/avif': ['avif', bytes => hasImageBrand(bytes, ['avif', 'avis'])],
  'image/heic': ['heic', bytes => hasImageBrand(bytes, ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'])],
  'image/heif': ['heif', bytes => hasImageBrand(bytes, ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'])],
};
const MIME_ALIASES = {'image/x-ms-bmp': 'image/bmp', 'image/vnd.microsoft.icon': 'image/x-icon'};

function hasImageBrand(bytes, brands) {
  if (bytes.length < 16 || bytes.toString('ascii', 4, 8) !== 'ftyp') return false;
  if (brands.includes(bytes.toString('ascii', 8, 12))) return true;
  const boxEnd = Math.min(bytes.readUInt32BE(0), bytes.length, 256);
  for (let offset = 16; offset + 4 <= boxEnd; offset += 4) {
    if (brands.includes(bytes.toString('ascii', offset, offset + 4))) return true;
  }
  return false;
}

function hasProductPermission(profile, customProfile, role) {
  const inherited = role === 'dono' || role === 'gerente';
  const custom = customProfile?.permissions;
  if (custom != null && typeof custom !== 'object') return false;
  if (custom != null) {
    return !Array.isArray(custom) && (Object.hasOwn(custom, 'produtos') ? custom.produtos === true : inherited);
  }
  const permissions = profile.permissions;
  return inherited || permissions?.produtos === true;
}

function createProductImageUpload({db, auth, getBucket, HttpsError}) {
  return async request => {
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError('unauthenticated', 'Entre novamente para enviar a foto.');

    const {storeId, contentType, data: encoded} = request.data || {};
    if (typeof storeId !== 'string' || !/^[a-zA-Z0-9_-]{1,150}$/.test(storeId) || storeId === '__all__') {
      throw new HttpsError('invalid-argument', 'Selecione uma loja válida.');
    }
    try {
      const bearer = request.rawRequest?.headers?.authorization;
      const token = await auth.verifyIdToken(bearer?.match(/^Bearer (.+)$/i)?.[1], true);
      if (token.uid !== uid) throw new Error('uid mismatch');
    } catch {
      throw new HttpsError('unauthenticated', 'Sua sessão não permite enviar fotos.');
    }

    const [profileSnap, customSnap, storeSnap] = await db.getAll(
      db.doc('users/' + uid), db.doc('customProfiles/' + uid), db.doc('lojas/' + storeId),
    );
    const profile = profileSnap.data();
    const role = normalizeRole(profile?.role, {strict: true});
    const deny = () => new HttpsError('permission-denied', 'Sem permissão de Produtos para enviar fotos nesta loja.');
    if (!profile || !['dono', 'gerente', 'atendente'].includes(role) ||
        !isUserActive(profile) || profile.authDisabled === true || profile.firebaseAuthDisabled === true ||
        !hasProductPermission(profile, customSnap.data(), role)) throw deny();
    let scope;
    try {
      scope = directoryStoreScope({...profile, role});
    } catch {
      throw deny();
    }
    if ((!scope.allStores && !scope.stores.includes(storeId)) || !storeSnap.exists ||
        storeSnap.get('deletionLock') != null) throw deny();

    const mime = typeof contentType === 'string' && Object.hasOwn(MIME_ALIASES, contentType)
      ? MIME_ALIASES[contentType] : contentType;
    const format = typeof mime === 'string' && Object.hasOwn(FORMATS, mime) ? FORMATS[mime] : null;
    if (!format || typeof encoded !== 'string' || !encoded.length || encoded.length > MAX_BASE64_LENGTH) {
      throw new HttpsError('invalid-argument', 'Escolha uma imagem em formato aceito, com até 20 MB.');
    }
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== encoded || !format[1](bytes)) {
      throw new HttpsError('invalid-argument', 'O conteúdo do arquivo não corresponde à imagem informada.');
    }

    // Publish a new object. Existing product references may share the previous image.
    const file = getBucket().file(`products/${storeId}/${Date.now()}_${randomUUID()}.${format[0]}`);
    await file.save(bytes, {
      resumable: false,
      preconditionOpts: {ifGenerationMatch: 0},
      metadata: {contentType: mime, metadata: {firebaseStorageDownloadTokens: randomUUID()}},
    });
    return {imageUrl: await getDownloadURL(file)};
  };
}

module.exports = {createProductImageUpload};
