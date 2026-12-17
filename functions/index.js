const {assertCustomerRelationship,grantCustomerRelationship}=require('./customer-store-relationship');
/**
 * Import function triggers from their respective sub-packages:
 *
 * const {onCall} = require("firebase-functions/v2/https");
 * const {onDocumentWritten} = require("firebase-functions/v2/firestore");
 *
 * See a full list of supported triggers at https://firebase.google.com/docs/functions
 */

const {onRequest, onCall, HttpsError} = require("firebase-functions/v2/https");
const {onDocumentCreated, onDocumentUpdated, onDocumentWritten} = require("firebase-functions/v2/firestore");
const {onSchedule} = require("firebase-functions/v2/scheduler");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const {FieldValue} = require('firebase-admin/firestore');
const express = require("express");
const cors = require("cors");
const crypto = require('crypto');
const {buildCheckoutWhatsApp} = require('./whatsapp-checkout');
const {createWhatsAppWorker, createWhatsAppWorkerFunctions} = require('./whatsapp-worker');
const {createWhatsAppAdminFunctions} = require('./whatsapp-admin');
const {createWhatsAppWebhook} = require('./whatsapp-webhook');
const {quoteFreight, totalWithFreight, validateFreightCoordinates,
  loadStoreFreightConfig, orderFreightSnapshot, assertFreightClaims} = require('./freight-core');
const {resolveFreightDistance, validateDeliveryDestination} = require('./freight-distance');
const {createStoreResolver,mountStoreRoutes,assertFulfillment} = require('./store-config');
const {createFiscalFunctions} = require('./fiscal');
const {createCaixaFunctions} = require('./caixa');
const {createEntreLojasFunctions} = require('./entre-lojas');
const {
  defaultCashPermissions,
  sanitizeCashPermissions,
} = require('./caixa-core');
const {
  USER_STATUS_ACTIVE,
  USER_STATUS_INACTIVE,
  countActiveOwners,
  getUserStatusPolicyViolation,
  isUserActive,
  managerHasUserStatusPermission,
  normalizeInactivationReason,
} = require('./user-status-core');

// Inicializa o Firebase Admin SDK
admin.initializeApp();
const db = admin.firestore();
const {createStaffCustomerDirectory,mountStaffCustomerDirectory,createDirectoryAuthorizer,canManageOperationalCustomerEdit,directoryStoreScope,createOperationalCustomerEditPolicy}=require('./staff-customer-directory');
const whatsappWorker = createWhatsAppWorker({db, logger});
Object.assign(exports, createWhatsAppWorkerFunctions({db, onDocumentCreated, onDocumentUpdated, onSchedule, logger, worker: whatsappWorker}));
Object.assign(exports, createWhatsAppAdminFunctions({db, onCall, HttpsError}));
exports.whatsappWebhook = onRequest({region: 'southamerica-east1', timeoutSeconds: 60, maxInstances: 2},
    createWhatsAppWebhook({db, logger}));
const auth = admin.auth();
const {createProductImageUpload} = require('./product-image-upload');
exports.uploadProductImage = onCall({region: 'us-central1', memory: '512MiB', concurrency: 2}, createProductImageUpload({
  db, auth, HttpsError, getBucket: () => admin.storage().bucket(),
}));
const {createCustomerAccount} = require('./checkout-auth');
const {ownsCustomer,customerOwnerUids}=require('./customer-ownership');
const {isClientStaffProfile,claimedClientPatch}=require('./crm-client-edit');
const {normalizeCustomerPhone}=require('./customer-phone');
const customerAccounts = createCustomerAccount({admin, db,getStoreAvailability:config=>getStoreAvailability(config), resolveStore:(...args)=>storeResolver.resolve(...args)});
const customerRegistry=customerAccounts.registry;
const {createAdminCustomerPreview,mountAdminCustomerPreview,previewDetails,assertNoPreviewMutation}=require('./admin-customer-preview');
const {createCustomerPhoneClaim}=require('./customer-phone-claim');
const {createCheckoutIdentity,MODES:CHECKOUT_MODES}=require('./checkout-identity');
const {assertOnlinePaymentAccess}=require('./checkout-payment-access');
const checkoutIdentities=createCheckoutIdentity({db});
const {addressOptions,createCheckoutAddresses}=require('./checkout-addresses');
const checkoutAddresses=createCheckoutAddresses({db,identities:checkoutIdentities});
const {createAddressVerificationProvider}=require('./address-verification-provider');
const {createAddressVerification,mountAddressVerification}=require('./address-verification');
const addressProvider=createAddressVerificationProvider({db,admin});
const addressVerification=createAddressVerification({db,identities:checkoutIdentities,provider:addressProvider});
const {createLegacyCustomerSession,mountLegacyCustomerSession}=require('./legacy-customer-session');
const legacyCustomerSession=createLegacyCustomerSession({db,verification:addressVerification});
const customerPhoneClaim=createCustomerPhoneClaim({db,accounts:customerAccounts,provider:addressProvider});
const {returnToken,returnAuthorization}=require('./payment-return-auth');
const {createPaymentService, cents, paymentError} = require('./checkout-payment');
const checkoutPayments = createPaymentService({db, admin});
const {paymentPrefill}=require('./payment-prefill');
const {RESERVATION_MS, shouldNotifyOrder} = require('./checkout-reservation');
const {claimOnlineOrderNotification} = require('./checkout-notification');
const {nativeToken,loadPaidAndroidRecipients,buildPaidAndroidMessage}=require('./paid-android-alert');
exports.expireCheckoutReservations = onSchedule({schedule:'every 5 minutes', region:'southamerica-east1'}, async () => {
  const results = await checkoutPayments.expireDue();
  for (const result of results) if (result.error) logger.error('checkout_reservation_expiry_failed', {paymentId:result.id});
});
async function checkoutToken(req) {
  const token = String(req.headers.authorization || '').match(/^Bearer (.+)$/)?.[1];
  if (!token) throw paymentError('Entre novamente para continuar.',401);
  try {return await auth.verifyIdToken(token, true);} catch {throw paymentError('Sessão inválida.',401);}
}
const LOOKUP_CLIENT_ALLOWED_ORIGINS = [
  'https://www.anaguimaraesdoceria.com.br',
  'https://anaguimaraesdoceria.com.br',
  'https://crmdoceria-9959e.web.app',
  'https://crmdoceria-9959e.firebaseapp.com',
  'http://localhost:5000',
  'http://127.0.0.1:5000',
];
// Preview sessions are never credentials for Customer-self operations.
const customerSelfCall=(handler,{readOnly=false}={})=>onCall({cors:LOOKUP_CLIENT_ALLOWED_ORIGINS},async request=>{
  if(request.rawRequest?.headers?.['x-customer-preview'] || request.data?.previewSession || request.data?.mode==='ADMIN_CUSTOMER_PREVIEW') {
    throw new HttpsError('permission-denied','Indisponível no modo administrativo.');
  }
  if(!readOnly) {
    try {await assertNoPreviewMutation(db,request.auth?.uid);} catch {throw new HttpsError('permission-denied','Indisponível no modo administrativo.');}
  }
  return handler(request);
});
exports.customerAccount = customerSelfCall( customerAccounts.account,{readOnly:true});
exports.customerCompleteProfile = customerSelfCall( customerAccounts.completeProfile);
exports.customerPhoneClaimStatus=customerSelfCall(customerPhoneClaim.status,{readOnly:true});
exports.customerPhoneClaimStart=customerSelfCall(customerPhoneClaim.start);
exports.customerPhoneClaimConfirm=customerSelfCall(customerPhoneClaim.confirm);
exports.customerUpdate = customerSelfCall( customerAccounts.update);
exports.customerOrders = customerSelfCall( customerAccounts.orders,{readOnly:true});
exports.customerOrderDetail = customerSelfCall( customerAccounts.orderDetail,{readOnly:true});
exports.customerReorderPreview = customerSelfCall( customerAccounts.reorderPreview);
exports.customerAddAddress = customerSelfCall( customerAccounts.addAddress);
exports.customerDeleteAddress = customerSelfCall( customerAccounts.deleteAddress);
exports.customerUpdateAddress = customerSelfCall( customerAccounts.updateAddress);
exports.customerSetDefaultAddress = customerSelfCall( customerAccounts.setDefaultAddress);
const STORE_INFO_DOC_ID = 'dados';
const CONFIG_DOC_ID = 'config';
const ROLE_OWNER = 'dono';
const STORE_ALL_KEY = '__all__';
const ROLE_MANAGER = 'gerente';
const ROLE_ATTENDANT = 'atendente';
const ROLE_ACCOUNTANT = 'contador';
const ROLE_CLIENT = 'cliente';
const MENU_PERMISSION_KEYS = [
  'pagina-inicial',
  'dashboard',
  'clientes',
  'pedidos',
  'produtos',
  'entre-lojas',
  'agenda',
  'fornecedores',
  'relatorios',
  'meu-espaco',
  'financeiro',
  'nota-fiscal',
  'configuracoes',
];
const ACCOUNTANT_RESTRICTED_MODULES = new Set(['configuracoes']);
const ENTRE_LOJAS_TRANSFER_STATUS_VALUES = [
  'rascunho',
  'aguardando_conferencia',
  'conferencia_sem_divergencia',
  'conferencia_com_divergencia',
  'pagamento_informado',
  'pagamento_confirmado',
  'pagamento_contestado',
  'cancelado',
  'cancelada',
];

const normalizeRole = (role) => {
  if (!role || typeof role !== 'string') return ROLE_ATTENDANT;
  const value = role.toLowerCase();
  if ([ROLE_OWNER, ROLE_MANAGER, ROLE_ATTENDANT, ROLE_ACCOUNTANT, ROLE_CLIENT].includes(value)) {
    return value;
  }
  if (value === 'client') return ROLE_CLIENT;
  if (value === 'accountant') return ROLE_ACCOUNTANT;
  if (value === 'admin') return ROLE_OWNER;
  return ROLE_ATTENDANT;
};

const getDefaultPermissionsForRole = (role) => {
  const basePermissions = MENU_PERMISSION_KEYS.reduce((acc, key) => {
    acc[key] = false;
    return acc;
  }, {});

  const normalizedRole = normalizeRole(role);

  if (normalizedRole === ROLE_OWNER) {
    return MENU_PERMISSION_KEYS.reduce((acc, key) => {
      acc[key] = true;
      return acc;
    }, {});
  }

  if (normalizedRole === ROLE_MANAGER) {
    return {
      ...basePermissions,
      'pagina-inicial': true,
      dashboard: true,
      clientes: true,
      pedidos: true,
      produtos: true,
      'entre-lojas': true,
      agenda: true,
      fornecedores: true,
      relatorios: true,
      'meu-espaco': true,
      financeiro: true,
      'nota-fiscal': true,
      configuracoes: true,
    };
  }

  if (normalizedRole === ROLE_ACCOUNTANT) {
    return {
      ...basePermissions,
      'pagina-inicial': true,
      dashboard: true,
      relatorios: true,
      financeiro: true,
      'nota-fiscal': true,
    };
  }

  if (normalizedRole === ROLE_CLIENT) {
    return {
      ...basePermissions,
      'pagina-inicial': true,
      'meu-espaco': true,
    };
  }

  return {
    ...basePermissions,
    'pagina-inicial': true,
    clientes: true,
    pedidos: true,
    'entre-lojas': true,
    agenda: true,
    fornecedores: true,
    'meu-espaco': true,
  };
};

const sanitizePermissions = (permissions, role) => {
  const defaults = getDefaultPermissionsForRole(role);
  if (!permissions || typeof permissions !== 'object') {
    return defaults;
  }

  return MENU_PERMISSION_KEYS.reduce((acc, key) => {
    if (normalizeRole(role) === ROLE_ACCOUNTANT && ACCOUNTANT_RESTRICTED_MODULES.has(key)) {
      acc[key] = false;
      return acc;
    }
    if (normalizeRole(role) === ROLE_ATTENDANT && key === 'fornecedores') {
      acc[key] = true;
      return acc;
    }
    if (Object.prototype.hasOwnProperty.call(permissions, key)) {
      acc[key] = Boolean(permissions[key]);
    } else {
      acc[key] = defaults[key];
    }
    return acc;
  }, {});
};

const getDefaultPermissionDetailsForRole = (role, permissionsInput = null) => {
  const permissions = permissionsInput || getDefaultPermissionsForRole(role);
  const normalizedRole = normalizeRole(role);
  return {
    clientes: previewDetails(normalizedRole,permissions,null),
    'entre-lojas': {
      statuses: permissions?.['entre-lojas'] ? [...ENTRE_LOJAS_TRANSFER_STATUS_VALUES] : [],
    },
    caixa: permissions?.fornecedores ?
      defaultCashPermissions(role) :
      defaultCashPermissions(ROLE_ACCOUNTANT),
    configuracoes: {
      manage_payment_settings: normalizedRole === ROLE_OWNER,
      gerenciarStatusUsuarios: normalizedRole === ROLE_OWNER,
    },
  };
};

const sanitizePermissionDetails = (permissionDetails, role, permissionsInput = null) => {
  const permissions = permissionsInput || getDefaultPermissionsForRole(role);
  const details = permissionDetails && typeof permissionDetails === 'object' ? permissionDetails : null;
  const entreLojasDetails = details?.['entre-lojas'] || details?.entreLojas || null;
  const rawStatuses = permissions?.['entre-lojas'] && entreLojasDetails ?
    (Array.isArray(entreLojasDetails.statuses) ?
      entreLojasDetails.statuses :
      (Array.isArray(entreLojasDetails.status) ? entreLojasDetails.status : [])) :
    (permissions?.['entre-lojas'] ? [...ENTRE_LOJAS_TRANSFER_STATUS_VALUES] : []);
  const statuses = Array.from(new Set(rawStatuses
      .map((status) => String(status || '').trim())
      .filter((status) => ENTRE_LOJAS_TRANSFER_STATUS_VALUES.includes(status))));
  const caixaDetails = details?.caixa || details?.cash || null;
  const configuracoesDetails = details?.configuracoes || details?.settings || {};
  const normalizedRole = normalizeRole(role);

  return {
    clientes: {
      ...previewDetails(normalizedRole,permissions,details),
      ...(typeof details?.clientes?.edit_operational_customer === 'boolean'
        ? {edit_operational_customer: details.clientes.edit_operational_customer} : {}),
    },
    'entre-lojas': {statuses},
    caixa: permissions?.fornecedores ?
      sanitizeCashPermissions(caixaDetails, role) :
      defaultCashPermissions(ROLE_ACCOUNTANT),
    configuracoes: {
      manage_payment_settings: normalizedRole === ROLE_OWNER || (normalizedRole === ROLE_MANAGER && configuracoesDetails.manage_payment_settings === true),
      gerenciarStatusUsuarios: normalizedRole === ROLE_OWNER || (
        normalizedRole === ROLE_MANAGER &&
        configuracoesDetails.gerenciarStatusUsuarios === true
      ),
    },
  };
};

const ensureCustomProfile = async (uid, role, permissionsInput = null, permissionDetailsInput = null, editOperationalCustomer, writer) => {
  const permissions = sanitizePermissions(permissionsInput, role);
  const permissionDetails = permissionDetailsInput &&
    typeof permissionDetailsInput === 'object' ?
    sanitizePermissionDetails(permissionDetailsInput, role, permissions) :
    getDefaultPermissionDetailsForRole(role, permissions);
  // Persist this capability only from the explicit, authorized admin change.
  // Ordinary profile saves and permission reads preserve the existing grant.
  delete permissionDetails.clientes.edit_operational_customer;
  if (typeof editOperationalCustomer === 'boolean') {
    permissionDetails.clientes.edit_operational_customer = editOperationalCustomer;
  }
  const ref = db.collection('customProfiles').doc(uid);
  const data = {uid, permissions, permissionDetails, role, updatedAt: FieldValue.serverTimestamp()};
  if (writer) writer.set(ref, data, {merge: true});
  else await ref.set(data, {merge: true});
  return {permissions, permissionDetails};
};

const getUserPermissions = async (uid, role) => {
  const snap = await db.collection('customProfiles').doc(uid).get();
  if (snap.exists) {
    const data = snap.data() || {};
    const sanitized = sanitizePermissions(data.permissions, role);
    const permissionDetails = sanitizePermissionDetails(data.permissionDetails, role, sanitized);
    await ensureCustomProfile(uid, role, sanitized, permissionDetails);
    return sanitized;
  }

  const ensured = await ensureCustomProfile(uid, role);
  return ensured.permissions;
};

const extractStoreIds = (profile) => {
  if (!profile) return [];
  if (Array.isArray(profile.lojaIds) && profile.lojaIds.length) return profile.lojaIds;
  if (Array.isArray(profile.lojas) && profile.lojas.length) return profile.lojas;
  if (Array.isArray(profile.lojaId) && profile.lojaId.length) return profile.lojaId;
  if (typeof profile.lojaId === 'string' && profile.lojaId.trim().length) return [profile.lojaId.trim()];
  return [];
};

const userHasAccessToStores = (requesterStores, targetStores) => {
  if (!targetStores || targetStores.length === 0) {
    return true;
  }
  if (!requesterStores || requesterStores.length === 0) {
    return false;
  }
  return targetStores.every((storeId) => requesterStores.includes(storeId));
};

const getUserProfile = async (uid, tx = null) => {
  const ref = db.collection('users').doc(uid);
  const snap = await (tx ? tx.get(ref) : ref.get());
  return snap.exists ? snap.data() : {};
};

const assertActiveUser = async (uid, tx = null) => {
  if (!uid) {
    throw new HttpsError('unauthenticated', 'Você precisa estar autenticado.');
  }
  const profile = await getUserProfile(uid, tx);
  if (!Object.keys(profile).length) {
    throw new HttpsError('permission-denied', 'Perfil de usuário não encontrado.');
  }
  if (!isUserActive(profile)) {
    throw new HttpsError(
        'permission-denied',
        'Sua conta está inativa. Entre em contato com o responsável pela empresa.',
    );
  }
  return profile;
};

const onActiveUserCall = (optionsOrHandler, possibleHandler) => {
  const hasOptions = typeof optionsOrHandler !== 'function';
  const handler = hasOptions ? possibleHandler : optionsOrHandler;
  const guardedHandler = async (request) => {
    await assertActiveUser(request.auth?.uid);
    return handler(request);
  };
  return hasOptions ?
    onCall(optionsOrHandler, guardedHandler) :
    onCall(guardedHandler);
};

const verifyManagementAccess = async (uid, tx = null) => {
  const profile = await assertActiveUser(uid, tx);
  const role = normalizeRole(profile.role);
  const stores = extractStoreIds(profile);
  const ref = db.collection('customProfiles').doc(uid);
  const customProfileSnap = await (tx ? tx.get(ref) : ref.get());
  const customProfile = customProfileSnap.exists ? customProfileSnap.data() : {};
  const permissions = sanitizePermissions(
      customProfile.permissions || profile.permissions,
      role,
  );
  const permissionDetails = sanitizePermissionDetails(
      customProfile.permissionDetails || profile.permissionDetails,
      role,
      permissions,
  );

  if (role === ROLE_OWNER) {
    return {
      role,
      stores,
      allStores: stores.length === 0,
      profile,
      canGrantOperationalCustomerEdit: customProfile.capabilities?.manage_stores !== false,
      permissions,
      permissionDetails,
    };
  }

  if (role === ROLE_MANAGER) {
    if (!stores.length) {
      throw new HttpsError('permission-denied', 'Gerentes precisam estar associados a pelo menos uma loja.');
    }
    return {
      role,
      stores,
      allStores: false,
      profile,
      permissions,
      permissionDetails,
    };
  }

  throw new HttpsError('permission-denied', 'Você não tem permissão para realizar esta ação.');
};

const {createAdminOrderEdit,createOrderAuthorizer} = require('./admin-order-edit');
const adminOrderEdit = createAdminOrderEdit({db, admin, HttpsError, authorize:createOrderAuthorizer({db,HttpsError,assertActiveUser,sanitizePermissions,extractStoreIds})});
exports.adminOrderSave = onCall({region:'us-central1',timeoutSeconds:60},adminOrderEdit.save);
exports.adminOrderHistory = onCall({region:'us-central1',timeoutSeconds:60},adminOrderEdit.history);
const {createManualOrderPayment,createManualPaymentAuthorizer}=require('./manual-order-payment');
exports.adminOrderReceivePayment=onCall({region:'us-central1',timeoutSeconds:60},createManualOrderPayment({db,admin,HttpsError,
  authorize:createManualPaymentAuthorizer({db,HttpsError,assertActiveUser,sanitizePermissions,extractStoreIds,normalizeRole})}));
const {createStoreManagement}=require('./store-management');
const {persistedStaffRole,assertOwnerAccountChange}=require('./store-owner-policy');
const storeManagement=createStoreManagement({db,admin,HttpsError,assertActiveUser,extractStoreIds,normalizeRole,getAvailability:config=>getStoreAvailability(config)});
exports.storeManagementRead=onCall({region:'us-central1',timeoutSeconds:60},storeManagement.read);
exports.storeManagementWrite=onCall({region:'us-central1',timeoutSeconds:120},storeManagement.write);
const {createFulfillmentAdmin,createFulfillmentAuthorizer}=require('./store-fulfillment-admin');
const fulfillmentAdmin=createFulfillmentAdmin({db,admin,HttpsError,authorizeManage:storeManagement.owner,authorize:createFulfillmentAuthorizer({db,HttpsError,assertActiveUser,sanitizePermissions,extractStoreIds})});
exports.staffGetFulfillment=onCall({region:'us-central1',timeoutSeconds:30},fulfillmentAdmin.get);
exports.staffSaveFulfillment=onCall({region:'us-central1',timeoutSeconds:30},fulfillmentAdmin.save);

const assertNotManagingSelf = (requesterUid, targetUid) => {
  if (targetUid && requesterUid === targetUid) {
    throw new HttpsError('permission-denied', 'Você não pode alterar o próprio perfil ou permissões.');
  }
};

const grantsOwnerEquivalentPermissions = (role, permissionsInput, targetStores = []) => {
  if (normalizeRole(role) === ROLE_OWNER) return true;
  if (!permissionsInput || typeof permissionsInput !== 'object') return false;
  const sanitized = sanitizePermissions(permissionsInput, role);
  return !targetStores.length && MENU_PERMISSION_KEYS.every((permission) => sanitized[permission] === true);
};

const assertManagerCannotGrantOwnerAccess = (requester, targetRole, permissionsInput, targetStores = []) => {
  assertOwnerAccountChange(requester,normalizeRole(targetRole),null,HttpsError);
  if (requester.role !== ROLE_MANAGER) return;
  if (normalizeRole(targetRole) === ROLE_OWNER || grantsOwnerEquivalentPermissions(targetRole, permissionsInput, targetStores)) {
    throw new HttpsError('permission-denied', 'Gerentes não podem conceder perfil ou permissões de dono.');
  }
};

const assertManagerCannotGrantUserStatusAccess = async (
    requester,
    targetUid,
    requestedPermissionDetails,
    tx = null,
) => {
  const ref = targetUid ? db.collection('customProfiles').doc(targetUid) : null;
  const existingDetails = ref ? (await (tx ? tx.get(ref) : ref.get())).data()?.permissionDetails : null;
  assertFinancialPermissionGrant(requester, requestedPermissionDetails, existingDetails);
  if(requester.role!==ROLE_OWNER &&
      requestedPermissionDetails?.clientes?.view_customer_as_readonly===true &&
      existingDetails?.clientes?.view_customer_as_readonly!==true) {
    throw new HttpsError('permission-denied','Somente um Dono pode conceder a visualização de clientes.');
  }

  if (
    requester.role !== ROLE_MANAGER ||
    !managerHasUserStatusPermission(requestedPermissionDetails)
  ) {
    return;
  }
  if (managerHasUserStatusPermission(existingDetails)) return;
  throw new HttpsError(
      'permission-denied',
      'Somente um Dono pode conceder a permissão de gerenciar status de usuários.',
  );
};

function assertOperationalCustomerEditChange(requester, value, existingStores, targetStores, role) {
  if (value === undefined) return;
  if (typeof value !== 'boolean') {
    throw new HttpsError('invalid-argument', 'A permissão de edição de clientes deve ser verdadeira ou falsa.');
  }
  const allowed = requester.canGrantOperationalCustomerEdit === true &&
    canManageOperationalCustomerEdit(requester.profile, existingStores, targetStores);
  if (!allowed || (value && ![ROLE_OWNER, ROLE_MANAGER, ROLE_ATTENDANT].includes(role))) {
    throw new HttpsError('permission-denied', 'Somente Dono autorizado para as lojas do usuário pode alterar a edição de clientes.');
  }
}

const rethrowHttpsError = (error) => {
  if (error instanceof HttpsError) {
    throw error;
  }
};

const verifyStoreReadAccess = async (uid) => {
  const profile = await assertActiveUser(uid);
  const role = normalizeRole(profile.role);
  const stores = extractStoreIds(profile);
  const permissions = await getUserPermissions(uid, role);

  if (role === ROLE_OWNER) {
    return {role, stores, allStores: stores.length === 0, permissions, profile};
  }

  if ([ROLE_MANAGER, ROLE_ACCOUNTANT].includes(role)) {
    if (!stores.length) {
      throw new HttpsError('permission-denied', 'Este usuário precisa estar associado a pelo menos uma loja.');
    }
    return {role, stores, allStores: false, permissions, profile};
  }

  throw new HttpsError('permission-denied', 'Você não tem permissão para consultar esta operação.');
};

const {createPaymentSettings,assertFinancialPermissionGrant}=require('./payment-settings');
const paymentSettings=createPaymentSettings({db,admin,normalizeRole,extractStoreIds});
exports.paymentSettingsGet=onCall({region:'us-central1'},paymentSettings.get);
exports.paymentSettingsSave=onCall({region:'us-central1'},paymentSettings.save);
const {createInfinitePaySecretStore}=require('./infinitepay-secret-store');
const {createPaymentCredentials}=require('./payment-credentials');
const paymentCredentials=createPaymentCredentials({db,HttpsError,projectId:db.projectId,authorizeRequest:paymentSettings.authorizeCredential,authorizeTransaction:paymentSettings.authorizeTransaction,secretStore:createInfinitePaySecretStore({projectId:db.projectId})});
const paymentCredentialRuntime={region:'us-central1',serviceAccount:`payment-credentials@${db.projectId}.iam.gserviceaccount.com`,timeoutSeconds:120,maxInstances:2,concurrency:10};
exports.paymentCredentialSave=onCall(paymentCredentialRuntime,paymentCredentials.save);
exports.paymentCredentialActivate=onCall(paymentCredentialRuntime,paymentCredentials.activate);

const verifyPointStoreAccess = async (uid, lojaId) => {
  const profile = await assertActiveUser(uid);
  if (!lojaId || lojaId === STORE_ALL_KEY) {
    throw new HttpsError('failed-precondition', 'Selecione uma loja específica para registrar o ponto.');
  }
  const role = normalizeRole(profile.role);
  const stores = extractStoreIds(profile);

  if (role === ROLE_OWNER && stores.length === 0) {
    return {profile, role, stores, allStores: true};
  }
  if ([ROLE_OWNER, ROLE_MANAGER, ROLE_ATTENDANT, ROLE_ACCOUNTANT].includes(role) && stores.includes(lojaId)) {
    return {profile, role, stores, allStores: false};
  }
  throw new HttpsError('permission-denied', 'Você não tem permissão para registrar ponto nesta loja.');
};

const POINT_DEFAULT_EXPECTED_MINUTES = 8 * 60;
const POINT_DAILY_BANK_LIMIT_MINUTES = 15;
const POINT_SATURDAY_BANK_LIMIT_MINUTES = 5 * 60;
const POINT_MISSING_LUNCH_BANK_MINUTES = 60;
const POINT_WEEK_DAY_VALUES = ['0', '1', '2', '3', '4', '5', '6'];
const POINT_WORK_SCHEDULE_TYPE_VALUES = ['seg-sex', 'seg-sab-folga', 'personalizada'];
const DEFAULT_POINT_DAILY_LOADS = {
  0: '00:00',
  1: '08:00',
  2: '08:00',
  3: '08:00',
  4: '08:00',
  5: '08:00',
  6: '05:00',
};
const DEFAULT_POINT_WORK_SCHEDULE = {
  tipoEscala: 'seg-sex',
  diasTrabalho: ['1', '2', '3', '4', '5'],
  cargaHorariaPorDia: DEFAULT_POINT_DAILY_LOADS,
  folgaSemanal: '',
  folgaVariavel: false,
  horarioPadrao: {
    entrada: '09:30',
    almocoSaida: '12:00',
    almocoRetorno: '13:00',
    saida: '18:30',
    intervaloMinutos: 60,
  },
};

const parsePointDurationToMinutes = (value, fallback = 0) => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.round(value));
  }
  if (typeof value !== 'string') return fallback;
  const text = value.trim();
  if (!text) return fallback;
  const timeMatch = text.match(/^(\d{1,3}):(\d{2})$/);
  if (timeMatch) {
    const hours = Number(timeMatch[1]);
    const minutes = Number(timeMatch[2]);
    if (Number.isFinite(hours) && Number.isFinite(minutes)) return (hours * 60) + minutes;
  }
  const numberMatch = text.replace(',', '.').match(/^(\d+(?:\.\d+)?)$/);
  if (numberMatch) {
    const hours = Number(numberMatch[1]);
    if (Number.isFinite(hours)) return Math.round(hours * 60);
  }
  return fallback;
};

const formatPointDurationInput = (minutes) => {
  const normalized = Math.max(0, Number(minutes) || 0);
  const hours = Math.floor(normalized / 60);
  const mins = normalized % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
};

const sanitizePointTimeInput = (value, fallback = '') => {
  if (typeof value !== 'string') return fallback;
  const text = value.trim();
  return /^\d{1,2}:\d{2}$/.test(text) ? text : fallback;
};

const sanitizeEmployeeWorkSchedule = (input = null) => {
  const source = input && typeof input === 'object' ? input : {};
  const type = POINT_WORK_SCHEDULE_TYPE_VALUES.includes(source.tipoEscala) ?
    source.tipoEscala :
    DEFAULT_POINT_WORK_SCHEDULE.tipoEscala;
  const defaultWorkdays = type === 'seg-sab-folga' ?
    ['1', '2', '3', '4', '5', '6'] :
    [...DEFAULT_POINT_WORK_SCHEDULE.diasTrabalho];
  const rawWorkdays = Array.isArray(source.diasTrabalho) && source.diasTrabalho.length ?
    source.diasTrabalho :
    defaultWorkdays;
  const diasTrabalho = Array.from(new Set(
      rawWorkdays
          .map((day) => String(day))
          .filter((day) => POINT_WEEK_DAY_VALUES.includes(day)),
  ));
  const rawLoads = source.cargaHorariaPorDia && typeof source.cargaHorariaPorDia === 'object' ?
    source.cargaHorariaPorDia :
    {};
  const cargaHorariaPorDia = POINT_WEEK_DAY_VALUES.reduce((acc, day) => {
    const fallbackMinutes = parsePointDurationToMinutes(DEFAULT_POINT_DAILY_LOADS[day], 0);
    acc[day] = formatPointDurationInput(parsePointDurationToMinutes(rawLoads[day], fallbackMinutes));
    return acc;
  }, {});
  const rawBreak = source.horarioPadrao?.intervaloMinutos;

  return {
    tipoEscala: type,
    diasTrabalho,
    cargaHorariaPorDia,
    folgaSemanal: POINT_WEEK_DAY_VALUES.includes(String(source.folgaSemanal)) ?
      String(source.folgaSemanal) :
      '',
    folgaVariavel: Boolean(source.folgaVariavel),
    horarioPadrao: {
      entrada: sanitizePointTimeInput(source.horarioPadrao?.entrada, DEFAULT_POINT_WORK_SCHEDULE.horarioPadrao.entrada),
      almocoSaida: sanitizePointTimeInput(source.horarioPadrao?.almocoSaida, DEFAULT_POINT_WORK_SCHEDULE.horarioPadrao.almocoSaida),
      almocoRetorno: sanitizePointTimeInput(source.horarioPadrao?.almocoRetorno, DEFAULT_POINT_WORK_SCHEDULE.horarioPadrao.almocoRetorno),
      saida: sanitizePointTimeInput(source.horarioPadrao?.saida, DEFAULT_POINT_WORK_SCHEDULE.horarioPadrao.saida),
      intervaloMinutos: Math.max(0, Math.round(Number(rawBreak) || DEFAULT_POINT_WORK_SCHEDULE.horarioPadrao.intervaloMinutos)),
    },
  };
};

const getPointScheduleDayInfo = (scheduleInput, date) => {
  const schedule = sanitizeEmployeeWorkSchedule(scheduleInput);
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    return {isWorkday: false, expectedMinutes: 0, isWeeklyDayOff: false, schedule};
  }
  const dayKey = String(date.getDay());
  const isWeeklyDayOff = !schedule.folgaVariavel && schedule.folgaSemanal === dayKey;
  const isWorkday = schedule.diasTrabalho.includes(dayKey) && !isWeeklyDayOff;
  const expectedMinutes = isWorkday ? parsePointDurationToMinutes(schedule.cargaHorariaPorDia[dayKey], 0) : 0;
  return {isWorkday, expectedMinutes, isWeeklyDayOff, schedule};
};

const pointTimeToMinutes = (value) => {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes) || hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
};

const formatPointMinutes = (minutes) => {
  const normalized = Number(minutes) || 0;
  const hrs = Math.floor(Math.abs(normalized) / 60);
  const mins = Math.abs(normalized) % 60;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
};

const formatSignedPointMinutes = (minutes) => {
  const normalized = Number(minutes) || 0;
  const sign = normalized < 0 ? '-' : normalized > 0 ? '+' : '';
  const abs = Math.abs(normalized);
  const hrs = Math.floor(abs / 60);
  const mins = abs % 60;
  return `${sign}${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
};

const hasPointTimeValue = (value) => pointTimeToMinutes(value) !== null;

const toPointInterval = (startValue, endValue, source = null) => {
  const start = typeof startValue === 'number' ? startValue : pointTimeToMinutes(startValue);
  const end = typeof endValue === 'number' ? endValue : pointTimeToMinutes(endValue);
  if (start === null || end === null || end <= start) return null;
  return {start, end, source};
};

const mergePointIntervals = (intervals = []) => {
  const sorted = intervals
    .filter(Boolean)
    .map((interval) => ({...interval}))
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const merged = [];
  sorted.forEach((interval) => {
    const previous = merged[merged.length - 1];
    if (!previous || interval.start > previous.end) {
      merged.push(interval);
      return;
    }
    previous.end = Math.max(previous.end, interval.end);
  });
  return merged;
};

const sumPointIntervals = (intervals = []) => intervals.reduce(
  (total, interval) => total + (interval.end - interval.start),
  0,
);

const subtractPointIntervals = (baseIntervals = [], deductions = []) => {
  const base = mergePointIntervals(baseIntervals);
  const cuts = mergePointIntervals(deductions);
  return base.flatMap((interval) => {
    let fragments = [interval];
    cuts.forEach((cut) => {
      fragments = fragments.flatMap((fragment) => {
        if (cut.end <= fragment.start || cut.start >= fragment.end) return [fragment];
        const pieces = [];
        if (cut.start > fragment.start) pieces.push({start: fragment.start, end: cut.start});
        if (cut.end < fragment.end) pieces.push({start: cut.end, end: fragment.end});
        return pieces;
      });
    });
    return fragments;
  });
};

const getActivePointSupplementalPeriods = (record = {}) => (
  Array.isArray(record.periodosComplementares) ?
    record.periodosComplementares.filter((period) => period && period.ativo !== false) :
    []
);

const getLegacyPointEvents = (record = {}) => [
  record.horaEntrada && {
    tipo: 'entrada',
    hora: record.horaEntrada,
    origem: 'funcionaria',
    localizacao: record.localizacaoEntrada || null,
    endereco: record.localizacaoEntradaEndereco || '',
  },
  record.horaAlmocoSaida && {tipo: 'almoco_inicio', hora: record.horaAlmocoSaida, origem: 'funcionaria'},
  record.horaAlmocoRetorno && {tipo: 'almoco_fim', hora: record.horaAlmocoRetorno, origem: 'funcionaria'},
  record.horaSaida && {
    tipo: 'saida',
    hora: record.horaSaida,
    origem: 'funcionaria',
    localizacao: record.localizacaoSaida || null,
    endereco: record.localizacaoSaidaEndereco || '',
  },
].filter(Boolean);

const getPointEvents = (record = {}) => {
  const stored = Array.isArray(record.batidas) ? record.batidas.filter(Boolean) : [];
  return stored.length ? stored : getLegacyPointEvents(record);
};

const getPointOpenEvent = (record = {}) => {
  let openEvent = null;
  getPointEvents(record).forEach((event) => {
    if (event.tipo === 'entrada' || event.tipo === 'almoco_fim') openEvent = event;
    if (event.tipo === 'saida' || event.tipo === 'almoco_inicio') openEvent = null;
  });
  return openEvent;
};

const getPointEventWorkIntervals = (record = {}) => {
  const intervals = [];
  let openStart = null;
  getPointEvents(record).forEach((event) => {
    const minute = pointTimeToMinutes(event.hora);
    if (minute === null) return;
    if (event.tipo === 'entrada' || event.tipo === 'almoco_fim') {
      if (openStart === null) openStart = minute;
      return;
    }
    if ((event.tipo === 'saida' || event.tipo === 'almoco_inicio') && openStart !== null) {
      const interval = toPointInterval(openStart, minute, event);
      if (interval) intervals.push(interval);
      openStart = null;
    }
  });
  return intervals;
};

const getPointWorkIntervals = (record = {}) => {
  const storedPeriods = Array.isArray(record.periodosTrabalho) ?
    record.periodosTrabalho
      .filter((period) => period && period.ativo !== false)
      .flatMap((period) => {
        const start = period.horaInicio || period.inicio;
        const end = period.horaFim || period.fim;
        const startMinutes = pointTimeToMinutes(start);
        const endMinutes = pointTimeToMinutes(end);
        const lunchStart = pointTimeToMinutes(period.horaAlmocoSaida);
        const lunchReturn = pointTimeToMinutes(period.horaAlmocoRetorno);
        const hasValidLunch = startMinutes !== null && endMinutes !== null &&
          lunchStart !== null && lunchReturn !== null &&
          lunchStart > startMinutes && lunchReturn > lunchStart && lunchReturn < endMinutes;
        if (!hasValidLunch) return [toPointInterval(start, end, period)].filter(Boolean);
        return [
          toPointInterval(startMinutes, lunchStart, period),
          toPointInterval(lunchReturn, endMinutes, period),
        ].filter(Boolean);
      })
      .filter(Boolean) :
    [];
  const entrada = pointTimeToMinutes(record.horaEntrada);
  const saida = pointTimeToMinutes(record.horaSaida);
  const almocoSaida = pointTimeToMinutes(record.horaAlmocoSaida);
  const almocoRetorno = pointTimeToMinutes(record.horaAlmocoRetorno);
  const legacyIntervals = [];
  if (entrada !== null && saida !== null) {
    if (almocoSaida !== null && almocoRetorno !== null) {
      legacyIntervals.push(toPointInterval(entrada, almocoSaida), toPointInterval(almocoRetorno, saida));
    } else if (almocoSaida === null && almocoRetorno === null) {
      legacyIntervals.push(toPointInterval(entrada, saida));
    }
  }
  return mergePointIntervals([
    ...legacyIntervals.filter(Boolean),
    ...getPointEventWorkIntervals(record),
    ...storedPeriods,
  ]);
};

const consolidatePointRecordsForCalculation = (records = [], primaryRecord = {}) => {
  const activeRecords = records.filter((record) => (
    record && record.ativo !== false && record.duplicadoArquivado !== true
  ));
  const workIntervals = mergePointIntervals(activeRecords.flatMap(getPointWorkIntervals));
  const supplementalKeys = new Set();
  const supplementalPeriods = activeRecords.flatMap((record) => (
    getActivePointSupplementalPeriods(record).filter((period) => {
      const key = [period.tipo, period.horaInicio, period.horaFim].join('|');
      if (supplementalKeys.has(key)) return false;
      supplementalKeys.add(key);
      return true;
    })
  ));
  const hasPeriodContent = workIntervals.length > 0 || supplementalPeriods.length > 0;
  return {
    ...primaryRecord,
    tipoLancamento: hasPeriodContent ? 'normal' : primaryRecord.tipoLancamento,
    faltaSemAbono: hasPeriodContent ? false : primaryRecord.faltaSemAbono,
    faltaAbonada: hasPeriodContent ? false : primaryRecord.faltaAbonada,
    abonoFalta: hasPeriodContent ? false : primaryRecord.abonoFalta,
    folgaCompensada: hasPeriodContent ? false : primaryRecord.folgaCompensada,
    liberacaoChefia: hasPeriodContent ? false : primaryRecord.liberacaoChefia,
    ferias: hasPeriodContent ? false : primaryRecord.ferias,
    lancamentoFerias: hasPeriodContent ? false : primaryRecord.lancamentoFerias,
    folga: hasPeriodContent ? false : primaryRecord.folga,
    feriado: hasPeriodContent ? false : primaryRecord.feriado,
    periodosTrabalho: workIntervals.map((interval, index) => ({
      id: `consolidado_${index}_${interval.start}_${interval.end}`,
      horaInicio: formatPointMinutes(interval.start),
      horaFim: formatPointMinutes(interval.end),
      origem: interval.source?.origem || 'funcionaria',
      ativo: true,
    })),
    periodosComplementares: supplementalPeriods,
  };
};

const isExcusedAbsenceRecord = (record = {}) => (
  record.tipoLancamento === 'abono_falta' ||
  record.faltaAbonada === true ||
  record.abonoFalta === true
);

const isVacationPointRecord = (record = {}) => (
  record.tipoLancamento === 'ferias' ||
  record.tipoLancamento === 'férias' ||
  record.ferias === true ||
  record.lancamentoFerias === true ||
  (!record.tipoLancamento && String(record.justificativa || '').trim().toLowerCase() === 'férias') ||
  (!record.tipoLancamento && String(record.justificativa || '').trim().toLowerCase() === 'ferias')
);

const normalizePointAdministrativeType = (value) => String(value || '')
  .trim()
  .toLowerCase()
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[\s-]+/g, '_');

const isAdministrativePointRecord = (record = {}) => (
  isVacationPointRecord(record) ||
  ['manual_pelo_gestor', 'falta', 'abono_falta', 'falta_abonada', 'folga_compensada', 'liberacao_chefia', 'folga', 'feriado']
    .includes(normalizePointAdministrativeType(record.tipoLancamento)) ||
  record.lancamentoManualGestor === true ||
  record.manualPeloGestor === true ||
  record.faltaSemAbono === true ||
  record.faltaAbonada === true ||
  record.abonoFalta === true ||
  record.folgaCompensada === true ||
  record.liberacaoChefia === true ||
  record.folga === true ||
  record.feriado === true
);

const parseExpectedPointMinutes = (...values) => {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.round(value);
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (!text) continue;
    const timeMatch = text.match(/(\d{1,3}):(\d{2})/);
    if (timeMatch) {
      const hours = Number(timeMatch[1]);
      const minutes = Number(timeMatch[2]);
      if (Number.isFinite(hours) && Number.isFinite(minutes)) return (hours * 60) + minutes;
    }
    const numberMatch = text.replace(',', '.').match(/(\d+(?:\.\d+)?)/);
    if (numberMatch) {
      const hours = Number(numberMatch[1]);
      if (Number.isFinite(hours) && hours > 0) return Math.round(hours * 60);
    }
  }
  return POINT_DEFAULT_EXPECTED_MINUTES;
};

const getPointRecordDate = (record = {}) => {
  const [year, month, day] = String(record.dia || '').split('-').map(Number);
  return year && month && day ? new Date(year, month - 1, day) : null;
};

const isBrazilNationalPointHoliday = (dayKey = '') => {
  const suffix = String(dayKey || '').slice(4);
  return ['-01-01', '-04-21', '-05-01', '-09-07', '-10-12', '-11-02', '-11-15', '-11-20', '-12-25']
    .includes(suffix);
};

const normalizePointBankStartDate = (value) => {
  if (!value) return "";
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  if (typeof value?.toDate === "function") {
    return value.toDate().toISOString().slice(0, 10);
  }
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text) return "";
  const isoMatch = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  const brMatch = text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (brMatch) return `${brMatch[3]}-${brMatch[2]}-${brMatch[1]}`;
  return "";
};

const getExpectedPointMinutesForDay = (record = {}) => {
  const date = getPointRecordDate(record);
  const dayOfWeek = date ? date.getDay() : null;
  const scheduleDay = getPointScheduleDayInfo(record.jornadaTrabalho, date);
  const expectedMinutes = parseExpectedPointMinutes(
    record.jornadaEsperadaMinutos,
    record.jornadaDiariaMinutos,
    record.cargaHorariaDiariaMinutos,
    record.jornadaEsperada,
    record.jornadaDiaria,
    record.cargaHorariaDiaria,
    record.horasDiarias
  );

  return {
    expectedMinutes: dayOfWeek !== null && scheduleDay.isWorkday && !isBrazilNationalPointHoliday(record.dia) ?
      (scheduleDay.expectedMinutes || expectedMinutes) :
      0,
    hasDate: dayOfWeek !== null,
  };
};

const isSaturdayPointRecord = (record = {}) => {
  const date = getPointRecordDate(record);
  return date instanceof Date && !Number.isNaN(date.getTime()) && date.getDay() === 6;
};

const isSegSabScheduledSaturdayWorkday = (record = {}) => {
  const date = getPointRecordDate(record);
  if (!(date instanceof Date) || Number.isNaN(date.getTime()) || date.getDay() !== 6) return false;
  const scheduleDay = getPointScheduleDayInfo(record.jornadaTrabalho, date);
  return scheduleDay.schedule?.tipoEscala === 'seg-sab-folga' && scheduleDay.isWorkday;
};

const calculatePointSummary = (record = {}) => {
  if (isExcusedAbsenceRecord(record)) {
    return {workedLabel: '', irregularidade: '', workedMinutes: null, irregularityMinutes: null, calculable: false};
  }

  const supplementalPeriods = getActivePointSupplementalPeriods(record);
  const actualIntervals = getPointWorkIntervals(record);
  const externalIntervals = supplementalPeriods
    .filter((period) => period.tipo === 'trabalho_externo')
    .map((period) => toPointInterval(period.horaInicio, period.horaFim, period))
    .filter(Boolean);
  const privateIntervals = supplementalPeriods
    .filter((period) => period.tipo === 'saida_particular')
    .map((period) => toPointInterval(period.horaInicio, period.horaFim, period))
    .filter(Boolean);
  const justifiedIntervals = supplementalPeriods
    .filter((period) => ['abono_periodo', 'liberacao_chefia_periodo'].includes(period.tipo))
    .map((period) => toPointInterval(period.horaInicio, period.horaFim, period))
    .filter(Boolean);
  const beforeDeductions = mergePointIntervals([...actualIntervals, ...externalIntervals]);
  const effectiveIntervals = subtractPointIntervals(beforeDeductions, privateIntervals);
  const workedMinutes = sumPointIntervals(effectiveIntervals);
  const justifiedRegisteredMinutes = sumPointIntervals(mergePointIntervals(justifiedIntervals));
  const {expectedMinutes, hasDate} = getExpectedPointMinutesForDay(record);
  const justifiedAppliedMinutes = Math.min(justifiedRegisteredMinutes, Math.max(expectedMinutes - workedMinutes, 0));
  const consideredMinutes = workedMinutes + justifiedAppliedMinutes;
  const hasOpenPeriod = Boolean(getPointOpenEvent(record));
  const hasCalculableContent = workedMinutes > 0 || justifiedRegisteredMinutes > 0 || (!hasOpenPeriod && expectedMinutes > 0 && !getPointEvents(record).length);

  if (!hasCalculableContent) {
    return {workedLabel: '', irregularidade: '', workedMinutes: null, irregularityMinutes: null, calculable: false};
  }

  const workedLabel = formatPointMinutes(workedMinutes);
  if (!hasDate) {
    return {
      workedLabel,
      irregularidade: '',
      workedMinutes,
      consideredMinutes,
      justifiedAppliedMinutes,
      irregularityMinutes: null,
      calculable: false,
    };
  }

  const diff = consideredMinutes - expectedMinutes;
  const irregularidade = diff === 0 ? '00:00' : formatSignedPointMinutes(diff);
  return {
    workedLabel,
    irregularidade,
    workedMinutes,
    consideredMinutes,
    justifiedAppliedMinutes,
    irregularityMinutes: diff,
    calculable: true,
  };
};

const formatPointBalanceCell = (minutes) => {
  const normalized = Number(minutes) || 0;
  return normalized === 0 ? '-' : formatSignedPointMinutes(normalized);
};

const hasMissingLunchBreak = (record = {}, summary = null) => (
  hasPointTimeValue(record.horaEntrada) &&
  hasPointTimeValue(record.horaSaida) &&
  summary?.calculable === true &&
  !hasPointTimeValue(record.horaAlmocoSaida) &&
  !hasPointTimeValue(record.horaAlmocoRetorno) &&
  getActivePointSupplementalPeriods(record).length === 0 &&
  getPointWorkIntervals(record).length <= 1
);

const calculatePointBalanceDistribution = (record = {}, summaryInput = null) => {
  const summary = summaryInput || calculatePointSummary(record);
  const irregularityMinutes = summary?.calculable && Number.isFinite(summary?.irregularityMinutes) ?
    summary.irregularityMinutes :
    null;
  let bancoHorasMinutes = 0;
  let horaExtraMinutes = 0;

  if (isExcusedAbsenceRecord(record)) {
    return {
      bancoHorasMinutes: 0,
      horaExtraMinutes: 0,
      bancoHoras: '-',
      horaExtra: '-',
      almocoNaoRegistradoBancoHoras: 0,
      calculable: false,
    };
  }

  const isScheduledSegSabSaturday = isSegSabScheduledSaturdayWorkday(record);
  const isSaturdayWorked = isSaturdayPointRecord(record) &&
    !isScheduledSegSabSaturday &&
    summary?.calculable === true &&
    Number.isFinite(summary?.workedMinutes) &&
    summary.workedMinutes > 0;
  const isScheduledSegSabSaturdayWorked = isScheduledSegSabSaturday &&
    summary?.calculable === true &&
    Number.isFinite(summary?.workedMinutes) &&
    summary.workedMinutes > 0;
  const missingLunchBankMinutes = !isSaturdayWorked &&
    !isScheduledSegSabSaturdayWorked &&
    hasMissingLunchBreak(record, summary) ?
    POINT_MISSING_LUNCH_BANK_MINUTES :
    0;

  if (isSaturdayWorked) {
    bancoHorasMinutes += Math.min(summary.workedMinutes, POINT_SATURDAY_BANK_LIMIT_MINUTES);
    horaExtraMinutes += Math.max(summary.workedMinutes - POINT_SATURDAY_BANK_LIMIT_MINUTES, 0);
  } else if (isScheduledSegSabSaturdayWorked) {
    if (irregularityMinutes > 0) {
      horaExtraMinutes += irregularityMinutes;
    } else if (irregularityMinutes < 0) {
      bancoHorasMinutes += irregularityMinutes;
    }
  } else if (irregularityMinutes > 0) {
    bancoHorasMinutes += Math.min(irregularityMinutes, POINT_DAILY_BANK_LIMIT_MINUTES);
    horaExtraMinutes += Math.max(irregularityMinutes - POINT_DAILY_BANK_LIMIT_MINUTES, 0);
  } else if (irregularityMinutes < 0) {
    bancoHorasMinutes += irregularityMinutes;
  }

  if (missingLunchBankMinutes > 0) {
    bancoHorasMinutes += missingLunchBankMinutes;
  }

  return {
    bancoHorasMinutes,
    horaExtraMinutes,
    bancoHoras: formatPointBalanceCell(bancoHorasMinutes),
    horaExtra: formatPointBalanceCell(horaExtraMinutes),
    almocoNaoRegistradoBancoHoras: missingLunchBankMinutes,
    calculable: summary?.calculable === true,
  };
};

const pointInconsistencies = (record = {}) => {
  const issues = [];
  if (Array.isArray(record.batidas) && record.batidas.length) {
    let state = 'sem_periodo';
    record.batidas.forEach((event) => {
      if (event.tipo === 'entrada') {
        if (state !== 'sem_periodo') issues.push('Entrada registrada enquanto já existia um período aberto.');
        state = 'trabalhando';
      } else if (event.tipo === 'almoco_inicio') {
        if (state !== 'trabalhando') issues.push('Início do almoço sem período de trabalho aberto.');
        state = 'almoco';
      } else if (event.tipo === 'almoco_fim') {
        if (state !== 'almoco') issues.push('Retorno do almoço sem início de almoço correspondente.');
        state = 'trabalhando';
      } else if (event.tipo === 'saida') {
        if (state !== 'trabalhando') issues.push('Saída registrada sem entrada correspondente.');
        state = 'sem_periodo';
      }
    });
    return [...new Set(issues)];
  }
  if (record.horaSaida && !record.horaEntrada) {
    issues.push('Saída registrada sem entrada correspondente.');
  }
  if (record.horaAlmocoSaida && !record.horaEntrada) {
    issues.push('Início do almoço registrado sem entrada correspondente.');
  }
  if (record.horaAlmocoRetorno && !record.horaAlmocoSaida) {
    issues.push('Retorno do almoço registrado sem início de almoço correspondente.');
  }
  if (record.horaAlmocoSaida && !record.horaAlmocoRetorno && record.horaSaida) {
    issues.push('Saída final registrada sem retorno do almoço.');
  }
  return issues;
};

const pointStatusPatch = (record = {}) => {
  if (isExcusedAbsenceRecord(record)) {
    return {
      inconsistente: false,
      necessitaAjuste: false,
      statusPonto: 'Falta abonada',
      inconsistencias: [],
    };
  }

  const issues = pointInconsistencies(record);
  if (issues.length) {
    return {
      inconsistente: true,
      necessitaAjuste: true,
      statusPonto: 'Pendente de ajuste',
      inconsistencias: issues,
    };
  }
  return {
    inconsistente: false,
    necessitaAjuste: false,
    statusPonto: getPointOpenEvent(record) ? 'Em andamento' : (getPointWorkIntervals(record).length ? 'Completo' : 'Sem registro'),
    inconsistencias: [],
  };
};

const requireStoreId = (req, res) => {
  const lojaId = req.params.lojaId || req.query.lojaId || req.body?.lojaId;
  if (!lojaId) {
    res.status(400).json({ message: 'Parâmetro lojaId é obrigatório.' });
    return null;
  }
  return lojaId;
};



const getStoreRef = (storeId) => db.collection('lojas').doc(storeId);

const getStoreConfigDoc = (storeId) => getStoreRef(storeId).collection('configuracoes').doc(CONFIG_DOC_ID);
const getStoreConfigCollection = (storeId, collectionName) => getStoreConfigDoc(storeId).collection(collectionName);
const getLegacyConfigDoc = (storeId, configId) => getStoreRef(storeId).collection('configuracoes').doc(configId);

const getLegacyInfoDoc = (storeId) => getStoreRef(storeId).collection('info').doc(STORE_INFO_DOC_ID);

const DEFAULT_STORE_TIMEZONE = 'America/Sao_Paulo';

const parseTimeToMinutes = (value) => {
  if (typeof value !== 'string') return null;
  const match = value.match(/^(\d{2}):(\d{2})$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return (hours * 60) + minutes;
};

const getNowInTimeZone = (timezone, now = new Date()) => {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone || DEFAULT_STORE_TIMEZONE,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(now);
  const weekdayRaw = parts.find((part) => part.type === 'weekday')?.value?.toLowerCase() || 'sun';
  const hour = Number(parts.find((part) => part.type === 'hour')?.value || '0');
  const minute = Number(parts.find((part) => part.type === 'minute')?.value || '0');
  const weekdayMap = {sun: 'sun', mon: 'mon', tue: 'tue', wed: 'wed', thu: 'thu', fri: 'fri', sat: 'sat'};
  const weekday = weekdayMap[weekdayRaw.slice(0, 3)] || 'sun';
  return {weekday, minutes: (hour * 60) + minute};
};

const getStoreAvailability = (storeConfig, now = new Date()) => {
  if (!storeConfig || typeof storeConfig !== 'object') return 'CONFIG_UNAVAILABLE';
  const overrideMode = storeConfig?.manualOverride?.mode || 'auto';
  if (overrideMode === 'force_open') return 'OPEN';
  if (overrideMode === 'force_closed') return 'CLOSED';
  if (overrideMode !== 'auto' || typeof storeConfig.timezone !== 'string' ||
      !storeConfig.timezone.trim() || !storeConfig.schedule ||
      typeof storeConfig.schedule !== 'object' || Array.isArray(storeConfig.schedule)) {
    return 'CONFIG_UNAVAILABLE';
  }

  let weekday;
  let minutes;
  try {
    ({weekday, minutes} = getNowInTimeZone(storeConfig.timezone, now));
  } catch (error) {
    return 'CONFIG_UNAVAILABLE';
  }

  const todayConfig = storeConfig.schedule[weekday];
  if (!todayConfig || typeof todayConfig.enabled !== 'boolean') return 'CONFIG_UNAVAILABLE';
  if (!todayConfig.enabled) return 'CLOSED';

  const openMinutes = parseTimeToMinutes(todayConfig.open);
  const closeMinutes = parseTimeToMinutes(todayConfig.close);
  if (openMinutes === null || closeMinutes === null || closeMinutes <= openMinutes) return 'CONFIG_UNAVAILABLE';

  return minutes >= openMinutes && minutes < closeMinutes ? 'OPEN' : 'CLOSED';
};

// API Express para o Cardápio Online
const app = express();
app.use(cors({origin: true})); // Habilita CORS para a API do cardápio
app.use(express.json());
const staffCustomerDirectory=createStaffCustomerDirectory({db,resolveCustomerId:id=>customerRegistry.resolveId(id),
  authorize:createDirectoryAuthorizer({db,assertActiveUser,normalizeRole,sanitizePermissions})});
// Specific lookup route is mounted after /clientes/buscar to preserve its contract.
const adminCustomerPreview=createAdminCustomerPreview({db,registry:customerRegistry,authorize:verifyManagementAccess});
mountAdminCustomerPreview(app,adminCustomerPreview,checkoutToken);
const storeResolver = createStoreResolver({db,getAvailability:getStoreAvailability,loadPaymentConfig:store=>checkoutPayments.config(store)});
mountStoreRoutes(app,storeResolver);
mountAddressVerification(app,addressVerification);
mountLegacyCustomerSession(app,legacyCustomerSession);
// Selection is explicit and independent of the browser's ambient Firebase session.
app.post('/checkout/identity',async(req,res)=>{
  try {
    const storeId=String(req.body?.storeId || '');
    if(!/^[\w-]{1,150}$/.test(storeId) || !(await db.doc(`lojas/${storeId}`).get()).exists) return res.status(404).json({code:'STORE_NOT_FOUND'});
    const mode=req.body?.mode;
    let uid=null,customerId=null;
    if(mode===CHECKOUT_MODES.STRONG) {
      const token=await checkoutToken(req);uid=token.uid;
      const account=await customerAccounts.account({auth:{uid,token}});
      customerId=account.customer?.id;
    }
    const ip=String(req.headers['x-forwarded-for'] || req.ip || 'unknown').split(',')[0].trim();
    await enforcePhoneLookupRateLimit({callerKeyHash:hashForPrivacy('checkout-identity:'+ip),phoneHash:null});
    return res.json(await checkoutIdentities.select({token:req.body?.checkoutIdentityToken,storeId,mode,uid,customerId}));
  } catch(e) {return res.status(e.httpStatus || (e.code==='permission-denied'?429:403)).json({code:e.code || 'CHECKOUT_IDENTITY_REQUIRED',message:e.code==='permission-denied'?'Muitas tentativas. Aguarde alguns minutos antes de tentar novamente.':'Para pagar online, entre com Google ou e-mail.'});}
});
app.get('/checkout/config', async (req,res) => {
  const store=String(req.query.lojaId || '');
  if(!/^[\w-]+$/.test(store)) return res.status(400).json({enabled:false});
  try {await checkoutPayments.config(store);return res.json({enabled:true});} catch {return res.json({enabled:false});}
});
app.post('/checkout/webhook', async(req,res)=>{
  try {return res.json(await checkoutPayments.reconcile(req.body));}
  catch(e){return res.status(e.httpStatus || 500).json({ok:false});}
});
app.post('/staff/payment-reconciliation/:method',async(req,res)=>{
  res.set('Cache-Control','no-store');
  try {
    const token=await checkoutToken(req),profile=await verifyManagementAccess(token.uid);
    const storeId=req.body?.storeId,method=req.params.method;
    if(typeof storeId!=='string' || !/^[\w-]{1,150}$/.test(storeId) || profile.permissions.financeiro!==true || (!profile.allStores && !profile.stores.includes(storeId))) throw paymentError('Sem permissão financeira nesta loja.',403);
    if(req.headers['x-customer-preview'] || req.body?.previewSession)throw paymentError('Indisponível em Admin Preview.',403);
    if(method==='list')return res.json(await checkoutPayments.financialEvents.list(storeId,req.body?.cursor));
    if(method==='payment')return res.json(await checkoutPayments.financialEvents.lookup(storeId,req.body?.paymentId));
    await assertNoPreviewMutation(db,token.uid);
    if(method==='register')return res.json(await checkoutPayments.financialEvents.register(req.body,{uid:token.uid,role:profile.role}));
    if(method==='reconcile')return res.json(await checkoutPayments.financialEvents.reconcileEvent(storeId,req.body?.eventId));
    if(method==='dismiss')return res.json(await checkoutPayments.financialEvents.dismiss(storeId,req.body?.eventId,req.body?.reason,{uid:token.uid,role:profile.role}));
    return res.status(404).json({message:'Operação não encontrada.'});
  }catch(e){return res.status(e.httpStatus || (e.code==='unauthenticated'?401:e.code==='permission-denied'?403:500)).json({message:e.httpStatus?e.message:'Não foi possível acessar a conciliação financeira.'});}
});
app.post('/checkout/payment-status', async(req,res)=>{
  try {
    res.set('Cache-Control','no-store');
    const user=req.headers.authorization ? await checkoutToken(req) : null;
    const paymentId=String(req.body?.paymentId || '');
    const credential=req.body?.paymentReturnToken;
    await checkoutPayments.status(paymentId,user?.uid,credential);
    if(req.body.transaction_nsu && (req.body.slug || req.body.invoice_slug)) {
      try {await checkoutPayments.reconcile({order_nsu:paymentId,transaction_nsu:req.body.transaction_nsu,slug:req.body.slug || req.body.invoice_slug});} catch(e) {if(e.httpStatus!==409) throw e;}
    }
    return res.json(await checkoutPayments.status(paymentId,user?.uid,credential));
  } catch(e) {return res.status(e.httpStatus || 500).json({message:e.message});}
});

const CLIENTS_COLLECTION = 'clientes';
const getClientsCollection = () => db.collection(CLIENTS_COLLECTION);

const sanitizeClientPayload = (input = {}) => {
  const {
    comprasIncrement,
    incrementarCompras,
    totalComprasIncrement,
    totalCompras,
    compras,
    numeroDeComprasIncrement,
    valorEmComprasIncrement,
    numeroDeCompras,
    valorEmCompras,
    lojasVisitadas,
    criadoEm,
    criadoEmOriginal,
    updatedAt,
    atualizadoEm,
    createdAt,
    ...rest
  } = input || {};

  for (const key of ['id', 'clientId', 'clienteId', 'authOwnerUid', 'authOwnerUids', 'identityRegistryVersion', 'canonicalCustomerId', 'canonicalStatus', 'legacyCustomerIds', 'legacyOrderPaths', 'normalizedPhone', 'phoneOwnership', 'phone_number', 'phone_verified_at', 'uid', 'authIdentities', 'customerId', 'phoneVerified', 'payment_status', 'order_status']) delete rest[key];
  delete rest.numeroDeComprasIncrement;
  delete rest.valorEmComprasIncrement;

  const purchaseCountIncrement = Number(
    numeroDeComprasIncrement ?? incrementarCompras ?? compras ?? 0,
  );

  const purchaseValueIncrement = Number(
    valorEmComprasIncrement ?? totalComprasIncrement ?? totalCompras ?? valorEmCompras ?? 0,
  );

  return {
    data: rest,
    purchaseCountIncrement: Number.isFinite(purchaseCountIncrement) ? purchaseCountIncrement : 0,
    purchaseValueIncrement: Number.isFinite(purchaseValueIncrement) ? purchaseValueIncrement : 0,
    createdAt: criadoEm || createdAt || criadoEmOriginal || null,
  };
};

const findClientByPhone = async phone=>findClientByNormalizedPhone(phone);

const normalizePhoneNumber=value=>{try{return normalizeCustomerPhone(value).national;}catch{return '';}};

const abbreviateName = (name) => {
  if (typeof name !== 'string' || !name.trim()) return 'Cliente';
  const parts = name.trim().split(/\s+/).filter(Boolean);

  if (parts.length === 1) {
    return parts[0];
  }

  return `${parts[0]} ${parts[parts.length - 1][0]}.`;
};

const getClientRegistrationStatus = (clientData = {}) => {
  const hasName = typeof clientData.nome === 'string' && clientData.nome.trim().length > 0;
  const hasBirthdate = typeof clientData.aniversario === 'string' && clientData.aniversario.trim().length > 0;
  const hasAddress = Array.isArray(clientData.enderecos) && clientData.enderecos.length > 0;

  return hasName && hasBirthdate && hasAddress ? 'completo' : 'incompleto';
};

const buildSafeClientPayload = (clientData = {}) => ({
  nome: typeof clientData.nome === 'string' ? clientData.nome : '',
  telefone: typeof clientData.telefone === 'string' ? clientData.telefone : '',
  aniversario: typeof clientData.aniversario === 'string' ? clientData.aniversario : '',
  enderecos: Array.isArray(clientData.enderecos) ? clientData.enderecos : [],
  lojasVisitadas: Array.isArray(clientData.lojasVisitadas) ? clientData.lojasVisitadas : [],
  statusCadastro: getClientRegistrationStatus(clientData),
  nomeAbreviado: abbreviateName(clientData.nome),
});

const findClientByNormalizedPhone=async phone=>{
  const result=await customerRegistry.resolvePhone(phone);
  if(!result.customerId)return null;
  const coupons=await customerRegistry.couponState(result.customerId);
  return {id:result.customerId,data:{...result.customer.data(),cuponsUsados:coupons.used,cuponsReservados:coupons.reserved},matchedPhone:result.phone.national};
};

const hashForPrivacy = (value) => crypto.createHash('sha256').update(String(value || '')).digest('hex');

const RATE_LIMIT_MAX_CALLS = 8;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_BLOCK_MS = 20 * 60 * 1000;

const enforcePhoneLookupRateLimit = async ({callerKeyHash, phoneHash}) => {
  const ref = db.collection('rateLimits').doc('phoneLookup').collection('entries').doc(callerKeyHash);
  const now = Date.now();

  await db.runTransaction(async (transaction) => {
    const snap = await transaction.get(ref);
    const currentData = snap.exists ? snap.data() || {} : {};

    const blockedUntil = Number(currentData.blockedUntil || 0);
    if (blockedUntil > now) {
      throw new HttpsError('permission-denied', 'Muitas tentativas. Aguarde alguns minutos antes de tentar novamente.');
    }

    const windowStart = Number(currentData.windowStart || 0);
    const isSameWindow = windowStart > 0 && now - windowStart < RATE_LIMIT_WINDOW_MS;
    const currentCount = isSameWindow ? Number(currentData.count || 0) : 0;
    const nextCount = currentCount + 1;

    const nextPayload = {
      count: nextCount,
      windowStart: isSameWindow ? windowStart : now,
      lastAttemptAt: now,
      lastPhoneHash: phoneHash,
      updatedAt: FieldValue.serverTimestamp(),
    };

    if (nextCount > RATE_LIMIT_MAX_CALLS) {
      nextPayload.blockedUntil = now + RATE_LIMIT_BLOCK_MS;
      transaction.set(ref, nextPayload, {merge: true});
      throw new HttpsError('permission-denied', 'Limite de tentativas excedido. Tente novamente mais tarde.');
    }

    transaction.set(ref, nextPayload, {merge: true});
  });
};

const createHttpError = (status, message, code = null) => {
  const error = new Error(message);
  error.httpStatus = status;
  if (code) error.code = code;
  return error;
};

const assertStoreOpen = (storeConfig) => {
  const availability = getStoreAvailability(storeConfig);
  if (availability === 'OPEN') return;
  if (availability === 'CLOSED') {
    throw createHttpError(403, 'A loja está fechada no momento. Volte em nosso horário de atendimento.', 'STORE_CLOSED');
  }
  throw createHttpError(503, 'Não foi possível verificar o horário da loja no momento.', 'CONFIG_UNAVAILABLE');
};

const normalizeCouponCode = (value) => (
  typeof value === 'string' && value.trim() ? value.trim().toUpperCase() : ''
);

const upsertClientDocument = async ({
  targetRef,
  data,
  lojaId,
  setCreatedIfMissing = false,
  purchaseCountIncrement = 0,
  purchaseValueIncrement = 0,
  createdAt = null,
  crmStaffUid = null,
}) => {
  const timestamp = FieldValue.serverTimestamp();
  let storeRelationshipVerified=false;
  if (crmStaffUid) {await staffCustomerDirectory.detail(crmStaffUid,lojaId,targetRef.id);storeRelationshipVerified=true;}
  return db.runTransaction(async (transaction) => {
    if(crmStaffUid)await assertCustomerRelationship({db,tx:transaction,storeId:lojaId,customerId:targetRef.id});
    const snap = await transaction.get(targetRef);
    if(!snap.exists) throw createHttpError(404,'Cliente não encontrado.');
    if(snap.data().canonicalStatus==='ALIAS') throw createHttpError(409,'Este cadastro foi consolidado. Reabra o cadastro principal.');
    if(data.telefone) customerRegistry.assertPhoneUnchanged(snap.data(),data.telefone);
    if (customerOwnerUids(snap.data()).length) {
      if (!crmStaffUid) throw createHttpError(403, 'Use Minha Conta para alterar este cadastro.');
      const [staffSnap, customSnap] = await Promise.all([
        transaction.get(db.collection('users').doc(crmStaffUid)),
        transaction.get(db.collection('customProfiles').doc(crmStaffUid)),
      ]);
      const patch = claimedClientPatch({customer: snap.data(), input: data, profile: staffSnap.data(), customProfile: customSnap.data(), lojaId, storeRelationshipVerified});
      if (Object.hasOwn(data, 'telefone')) customerRegistry.assertPhoneUnchanged(snap.data(), data.telefone);
      transaction.update(targetRef, {...patch, atualizadoEm: timestamp});
      transaction.create(db.collection('auditLogs').doc(), {
        action: 'CRM_CLIENT_PROFILE_UPDATED', adminUid: crmStaffUid, storeId: lojaId,
        customerId: targetRef.id, fields: Object.keys(patch), timestamp,
      });
      return {id: targetRef.id};
    }
    const payload = {
      ...data,
      lojaId: data.lojaId || lojaId || data.lojaId,
      atualizadoEm: timestamp,
    };

    if (lojaId) {
      payload.lojasVisitadas = FieldValue.arrayUnion(lojaId);
    }

    if (Number.isFinite(purchaseCountIncrement) && purchaseCountIncrement !== 0) {
      payload.numeroDeCompras = FieldValue.increment(purchaseCountIncrement);
    }

    if (Number.isFinite(purchaseValueIncrement) && purchaseValueIncrement !== 0) {
      payload.valorEmCompras = FieldValue.increment(purchaseValueIncrement);
    }

    if (!snap.exists && setCreatedIfMissing) {
      payload.criadoEm = createdAt || timestamp;
      payload.numeroDeCompras = payload.numeroDeCompras ?? 0;
      payload.valorEmCompras = payload.valorEmCompras ?? 0;
      payload.lojasVisitadas = lojaId ? FieldValue.arrayUnion(lojaId) : payload.lojasVisitadas;
    }

    transaction.set(targetRef, payload, {merge: true});
    return {id: targetRef.id};
  });
};

// Rota para buscar todos os produtos ativos
app.get("/produtos", async (req, res) => {
  const lojaId = requireStoreId(req, res);
  if (!lojaId) return;
  try {
    const snapshot = await db.collection("lojas").doc(lojaId).collection("produtos").where("status", "==", "Ativo").get();
    const products = snapshot.docs.map((doc) => ({id: doc.id, ...doc.data()}));
    res.status(200).json(products);
  } catch (error) {
    logger.error("Erro ao buscar produtos:", error);
    res.status(500).send("Erro ao buscar produtos.");
  }
});

// Rota para buscar cliente por telefone
async function isClientStaff(token,lojaId) {
  const staff=(await db.collection('users').doc(token.uid).get()).data();
  return isClientStaffProfile(staff,lojaId);
}
async function canManageClient(token,lojaId,clientId) {
  if(await isClientStaff(token,lojaId)) {await staffCustomerDirectory.detail(token.uid,lojaId,clientId);return true;}
  try {return (await customerAccounts.account({auth:{uid:token.uid,token}})).customer?.id===clientId;}
  catch {return false;}
}
app.get("/clientes/buscar", async (req, res) => {
  const lojaId = requireStoreId(req, res);
  if (!lojaId) return;

  const telefone = typeof req.query?.telefone === 'string' ? req.query.telefone.trim() : '';
  if (!telefone) {
    return res.status(400).json({message: 'Parâmetro telefone é obrigatório.'});
  }

  try {
    const token=await checkoutToken(req);
    if(!await isClientStaff(token,lojaId)) return res.status(403).json({message:'Utilize a identificação protegida por celular.'});
    const existing = await findClientByPhone(telefone);
    if (!existing) {
      return res.status(404).json({message: 'Cliente não encontrado.'});
    }

    return res.status(200).json(await staffCustomerDirectory.detail(token.uid,lojaId,existing.id));
  } catch (error) {
    logger.error("Erro ao buscar cliente por telefone:", error);
    res.status(500).send("Erro ao buscar cliente.");
  }
});

mountStaffCustomerDirectory(app,staffCustomerDirectory,checkoutToken);
// Compatibility route returns the same scoped, allowlisted CRM projection.
app.get("/clientes", async (req, res) => {
  const lojaId = requireStoreId(req, res);
  if (!lojaId) return;
  try {
    const token = await checkoutToken(req);
    const result=await staffCustomerDirectory.list(token.uid,lojaId);
    res.status(200).json(result.clients);
  } catch (error) {
    logger.error("Erro ao buscar clientes:", error);
    res.status(error.httpStatus || 500).json({message:error.message || 'Erro ao buscar clientes.'});
  }
});

// Rota para criar um novo cliente
app.post("/clientes", async (req, res) => {
  const lojaId = requireStoreId(req, res);
  if (!lojaId) return;

  try {
    const {checkoutIdentityToken,checkoutIdentityRevision,...incoming}=req.body || {};
    const {data: newClient, purchaseCountIncrement, purchaseValueIncrement} = sanitizeClientPayload(incoming);
    const telefone = typeof newClient.telefone === 'string' ? newClient.telefone.trim() : '';

    const staffToken=await checkoutToken(req).catch(()=>null);
    const staff=staffToken && await isClientStaff(staffToken,lojaId);
    if (staff) {
      const scope=await staffCustomerDirectory.scopeFor(staffToken.uid,lojaId);
      if (!scope.permissions?.clientes || lojaId==='__all__') throw createHttpError(403,'Cadastro exige permissão de Clientes nesta loja.');
    }
    if(!staff) {
      const context=await checkoutIdentities.read(checkoutIdentityToken,lojaId);
      if(context.mode!==CHECKOUT_MODES.PHONE || context.revision!==checkoutIdentityRevision || context.legacyCustomerId ||
        context.phoneHash!==hashForPrivacy(normalizePhoneNumber(telefone)) ||
        Object.keys(incoming).some(k=>!['nome','aniversario','telefone','enderecos','lojasVisitadas','numeroDeCompras','valorEmCompras','lojaId'].includes(k)) ||
        !Array.isArray(incoming.enderecos) || incoming.enderecos.length || purchaseCountIncrement || purchaseValueIncrement) {
        return res.status(403).json({message:'Confirme novamente a identificação. Endereços exigem verificação do telefone.'});
      }
    }
    const result=await customerRegistry.createOrGet({phone:telefone,data:{...newClient,lojasVisitadas:[lojaId],numeroDeCompras:0,valorEmCompras:0},
      staffRegistrationStore:staff?lojaId:null});
    if (result.registrationReplay) {
      // An existing operational registration acknowledges a retry without granting canonical access.
      return res.status(200).json({id: result.customerId, relationshipPending: result.relationshipPending});
    }
    if (!staff && !result.created) {
      return res.status(403).json({message:'Confirme novamente a identificação. Endereços exigem verificação do telefone.'});
    }
    const targetRef=getClientsCollection().doc(result.customerId);
    if(staff && !result.created) await upsertClientDocument({targetRef,data:newClient,lojaId,crmStaffUid:staffToken.uid,purchaseCountIncrement,purchaseValueIncrement});

    const responseStatus = result.created ? 201 : 200;
    res.status(responseStatus).json(staff&&!result.created?await staffCustomerDirectory.detail(staffToken.uid,lojaId,targetRef.id):{id:targetRef.id,...(staff?{relationshipPending:true}:{})});
  } catch (error) {
    logger.error("Erro ao criar cliente:", error);
    res.status(Number(error.httpStatus)||500).json({message:error.httpStatus?error.message:"Não foi possível salvar o cliente."});
  }
});

// Rota para atualizar um cliente (adicionar endereço ou registrar compra)
app.put("/clientes/:id", async (req, res) => {
  const lojaId = requireStoreId(req, res);
  if (!lojaId) return;

  try {
    const id=await customerRegistry.resolveId(req.params.id);
    const token = await checkoutToken(req);
    const staff = await isClientStaff(token,lojaId);
    if(!staff && !await canManageClient(token,lojaId,id)) return res.status(403).json({message:'Confirme seu telefone para gerenciar endereços.'});
    const {newAddress, ...rawData} = req.body || {};
    const {data: clientData, purchaseCountIncrement, purchaseValueIncrement} = sanitizeClientPayload(rawData);
    const clientRef = getClientsCollection().doc(id);
    const updates = {...clientData};

    if (newAddress) {
      updates.enderecos = FieldValue.arrayUnion(newAddress);
    }

    await upsertClientDocument({
      targetRef: clientRef,
      data: updates,
      lojaId,
      setCreatedIfMissing: true,
      crmStaffUid: staff ? token.uid : null,
      purchaseCountIncrement,
      purchaseValueIncrement,
    });

    const updatedSnap = await clientRef.get();
    res.status(200).json(staff?await staffCustomerDirectory.detail(token.uid,lojaId,id):{id, ...updatedSnap.data()});
  } catch (error) {
    logger.error("Erro ao atualizar cliente:", error);
    res.status(Number(error.httpStatus)||500).json({message:error.httpStatus?error.message:"Não foi possível atualizar o cliente."});
  }
});

// CRM deletion must not orphan the uniqueness index or erase identity/history.
app.delete('/clientes/:id',async(req,res)=>{
  const lojaId=requireStoreId(req,res);if(!lojaId)return;
  try {
    if(!await isClientStaff(await checkoutToken(req),lojaId))throw createHttpError(403,'Acesso restrito à equipe.');
    const id=await customerRegistry.resolveId(req.params.id);
    if(id!==req.params.id)throw createHttpError(409,'Abra o cadastro principal para continuar.');
    await db.runTransaction(async tx=>{
      await assertCustomerRelationship({db,tx,storeId:lojaId,customerId:id});
      const ref=getClientsCollection().doc(id),customer=await tx.get(ref);
      if(!customer.exists)throw createHttpError(404,'Cliente não encontrado.');
      const data=customer.data(),phone=normalizeCustomerPhone(data.telefone || data.phone_number);
      const [index,orders,identities]=await Promise.all([tx.get(customerRegistry.phoneRef(phone)),
        tx.get(db.collectionGroup('pedidos').where('clienteId','==',id).limit(1)),tx.get(db.collection('customerAuthIdentities').where('customerId','==',id).limit(1))]);
      if(data.authOwnerUid || data.authOwnerUids?.length || data.legacyCustomerIds?.length || data.enderecos?.length || !orders.empty || !identities.empty)
        throw createHttpError(409,'Este cadastro possui vínculos ou histórico. Use o status Inativo para preservá-los.');
      if(index.data()?.state!=='READY' || index.data()?.customerId!==id)throw createHttpError(409,'O cadastro precisa de conferência antes de excluir.');
      tx.delete(ref);tx.delete(index.ref);
    });
    return res.json({ok:true});
  }catch(e){return res.status(Number(e.httpStatus)||500).json({message:e.httpStatus?e.message:'Não foi possível excluir este cadastro.'});}
});


// Saved addresses are resolved in the authorized checkout context before choosing a destination.
function checkoutFreightPoint(savedAddress, deliveryPoint) {
  if (!savedAddress) return deliveryPoint;
  if (savedAddress.lat == null || savedAddress.lng == null) return null;
  return validateFreightCoordinates(savedAddress);
}

const quoteOrderFreight = async (transaction, storeId, primaryData, payload, pickup, address, point) => {
  try {
    await assertFulfillment({db,storeId,pickup,read:ref=>transaction.get(ref)});
    const config = pickup ? {} : await loadStoreFreightConfig({
      db, storeId, primaryData, read: (ref) => transaction.get(ref),
    });
    // A concurrent configuration edit cannot make V1 inherit the legacy R$2 minimum.
    if (!pickup && config.freteACombinar !== true) {
      const [store, contract] = await Promise.all([
        transaction.get(db.doc(`lojas/${storeId}`)),
        transaction.get(db.doc(`lojas/${storeId}/configuracoes/storefront`)),
      ]);
      if ((store.data()?.storeConfigVersion === 1 || contract.exists) &&
          (typeof config.valorMinimoFrete !== 'number' || !Number.isFinite(config.valorMinimoFrete) || config.valorMinimoFrete < 0)) {
        throw new Error('Configure explicitamente o mínimo de frete desta loja.');
      }
    }
    if (!pickup && config.freteACombinar !== true) validateFreightCoordinates(config);
    const distanceKm = pickup || config.freteACombinar === true ? null : await resolveFreightDistance({
      config, address, point,
    });
    const quote = quoteFreight({
      config,
      pickup,
      distanceKm,
    });
    const freight = orderFreightSnapshot({config, quote, storeId, distanceKm});
    assertFreightClaims(payload, freight, pickup);
    return freight;
  } catch (error) {
    if (error.httpStatus) throw error;
    throw createHttpError(400, error.message, 'FREIGHT_INVALID');
  }
};

// Rota para criar um novo pedido
// The legacy public route translates its wire format to the same order policy.
app.post("/pedidos", (req, res) => {
  const input = req.body || {};
  const cliente = input.cliente || {};
  if (input.clienteEndereco != null && cliente.endereco != null && input.clienteEndereco !== cliente.endereco) {
    return res.status(409).json({ok: false, code: 'FREIGHT_CHANGED', message: 'Confirme novamente o endereço de entrega.'});
  }
  const itens = Array.isArray(input.itens) ? input.itens.map(item => ({
    produtoId: item?.produtoId || item?.id,
    nome: item?.nome,
    quantity: item?.quantity ?? item?.quantidade,
    preco: item?.preco,
  })) : [];
  req.body = {
    lojaId: input.lojaId,
    checkoutIdentityToken: input.checkoutIdentityToken,
    idempotencyKey: input.idempotencyKey,
    cliente: {
      id: null,
      nome: input.clienteNome ?? cliente.nome,
      endereco: input.clienteEndereco ?? cliente.endereco ?? '',
      telefone: input.telefone ?? cliente.telefone,
    },
    itens,
    formaPagamento: input.formaPagamento,
    pagamento: {
      mode: input.pagamento?.mode,
      forma: input.pagamento?.forma ?? input.formaPagamento,
      formaPagamento: input.pagamento?.formaPagamento ?? input.formaPagamento,
    },
    subtotal: input.subtotal,
    desconto: input.desconto,
    cupom: input.cupom,
    origem: input.origem,
    delivery: input.delivery,
    ...(input.deliveryPoint != null ? {deliveryPoint:input.deliveryPoint} : {}),
    ...(input.valorFrete !== undefined ? {valorFrete: input.valorFrete} : {}),
    ...(input.frete !== undefined ? {frete: input.frete} : {}),
    distanciaFreteKm: input.distanciaFreteKm,
    whatsappConsent: input.whatsappConsent,
  };
  return confirmCheckout(req, res, {legacyRoute: true});
});

app.post("/checkout/confirmar", (req, res) => confirmCheckout(req, res));
app.post("/checkout/v2/confirmar", (req, res) =>
  confirmCheckout(req, res, {requireAcceptedQuote: true}));

function checkoutOrderResponse(id, order) {
  return {
    id,
    subtotal: order.subtotal,
    desconto: order.desconto,
    total: order.total,
    valorFrete: order.valorFrete,
    tipoFrete: order.tipoFrete,
    freteACombinar: order.freteACombinar,
    frete: order.frete,
    distanciaFreteKm: order.distanciaFreteKm,
    freteConfiguracao: order.freteConfiguracao,
    whatsappPhoneStatus: order.whatsappConfirmation?.phoneStatus,
  };
}

function checkoutAttemptConflict(message = 'O pedido já foi enviado com outros dados. Consulte o pedido existente.') {
  return Object.assign(paymentError(message,409),{code:'CHECKOUT_ATTEMPT_CONFLICT'});
}

async function confirmCheckout(req, res, {legacyRoute = false, requireAcceptedQuote = false} = {}) {
  const lojaId = requireStoreId(req, res);
  if (!lojaId) return;

  const cliente = req.body?.cliente || {};
  const itens = Array.isArray(req.body?.itens) ? req.body.itens : [];
  const pagamento = req.body?.pagamento || {};
  const cupom = req.body?.cupom || null;
  const subtotalInput = req.body?.subtotal;
  const subtotal = Number(subtotalInput ?? 0);
  const descontoInformado = Number(req.body?.desconto ?? 0);
  const origem = req.body?.origem === 'Plataforma' ? 'Plataforma' : 'Cardapio Online';
  const status = 'Pendente';
  const paymentMode = pagamento.mode;
  const explicitPaymentMode = paymentMode !== undefined;
  const online = paymentMode === 'ONLINE_NOW' || (!explicitPaymentMode && pagamento.forma === 'Online');

  if (!itens.length) {
    return res.status(400).json({ok: false, message: 'Adicione ao menos um item ao pedido.'});
  }

  if (!cliente?.nome || !cliente?.telefone) {
    return res.status(400).json({ok: false, message: 'Dados do cliente incompletos.'});
  }

  try {
    const identityToken = req.body?.checkoutIdentityToken;
    if (typeof identityToken !== 'string' || !identityToken) {
      return res.status(403).json({ok: false, code: 'CHECKOUT_IDENTITY_REQUIRED',
        message: 'Atualize o cardápio e selecione novamente como continuar.'});
    }
    let checkoutIdentity = await checkoutIdentities.read(identityToken, lojaId);
    const guest = checkoutIdentity.mode === CHECKOUT_MODES.GUEST;
    if (legacyRoute && !guest) {
      throw paymentError('Use o checkout atual para pedidos identificados.',403);
    }
    if (guest && (online || [pagamento.forma, pagamento.formaPagamento, req.body.formaPagamento].some(
      forma => typeof forma === 'string' && forma.trim().toLowerCase() === 'online',
    ))) {
      assertOnlinePaymentAccess(checkoutIdentity.mode);
    }
    if (explicitPaymentMode && !['ONLINE_NOW', 'AGREED_LATER'].includes(paymentMode)) throw paymentError('Escolha de pagamento inválida.',400);
    if (explicitPaymentMode && pagamento.forma !== (online ? 'Online' : 'A combinar')) throw paymentError('Escolha de pagamento inconsistente.',400);
    const whatsappConfirmation = buildCheckoutWhatsApp({phone: cliente.telefone,
      consent: req.body?.whatsappConsent, serverTimestamp: () => FieldValue.serverTimestamp()});
    let paymentConfig, paymentId, orderRef, attemptScope, paymentFingerprint, buyerEmail, checkoutCustomerId;
    let ownerUid=null;
    const checkoutIdentityRevision=checkoutIdentity.revision;
    // A stale ID token is not a checkout selection, including for offline orders.
    if(checkoutIdentity.mode===CHECKOUT_MODES.STRONG) {
      ownerUid=(await checkoutToken(req)).uid;
      checkoutIdentities.requireStrong(checkoutIdentity,ownerUid,cliente.id);
    } else {
      // Business association comes from the server context, never the browser.
      // This business association grants neither Firebase Auth nor private reads.
      cliente.id=checkoutIdentity.mode===CHECKOUT_MODES.PHONE?checkoutIdentity.legacyCustomerId:null;
      if(checkoutIdentity.mode===CHECKOUT_MODES.PHONE && checkoutIdentity.phoneHash && hashForPrivacy(normalizePhoneNumber(cliente.telefone))!==checkoutIdentity.phoneHash) throw paymentError('Identifique novamente o celular deste checkout.',403);
    }
    if (guest && !legacyRoute && !explicitPaymentMode && (pagamento.forma ?? pagamento.formaPagamento) !== 'A combinar') {
      throw paymentError('Escolha Combinar Pagamento para continuar como visitante.',403);
    }
    if(online || explicitPaymentMode || guest) {
      if(checkoutIdentity.mode===CHECKOUT_MODES.STRONG) {
      const token=await checkoutToken(req);ownerUid=token.uid;buyerEmail=token.email;
      checkoutIdentities.requireStrong(checkoutIdentity,ownerUid,cliente.id);
      let account;
      try {account=await customerAccounts.account({auth:{uid:ownerUid,token}});}
      catch(e) {
        if(['unauthenticated','permission-denied','not-found'].includes(e.code)) throw paymentError('Entre em sua conta de cliente para pagar online.',403);
        throw e;
      }
      checkoutCustomerId=account.customer?.id;
      if(!checkoutCustomerId || cliente.id!==checkoutCustomerId) throw paymentError('Entre em sua conta de cliente para pagar online.',403);
      } else if(guest) {
        // A server-issued guest context authorizes only its own purchase. A
        // typed phone is contact data, never proof of Customer ownership.
        const phone=normalizeCustomerPhone(cliente.telefone).national;
        cliente.telefone=phone;
        cliente.nome=typeof cliente.nome==='string'?cliente.nome.trim():'';
        if(!cliente.nome || cliente.nome.length>160) throw paymentError('Informe seu nome para o pedido.',400);
        if(cupom?.codigo) throw paymentError('Remova o cupom para continuar como visitante. Cupons exigem identificação do cliente.',403);
        checkoutCustomerId=null;
      } else {
        if(checkoutIdentity.mode!==CHECKOUT_MODES.PHONE || !checkoutIdentity.legacyCustomerId || !checkoutIdentity.phoneHash) throw paymentError('Identifique seu celular antes de continuar.',403);
        checkoutCustomerId=await customerRegistry.resolveId(checkoutIdentity.legacyCustomerId);
        cliente.id=checkoutCustomerId;
      }
    }
    const recordsPaymentChoice = explicitPaymentMode || guest;
    const recordedPaymentMode = guest ? 'AGREED_LATER' : paymentMode;
    const legacySubtotalOmitted = legacyRoute && subtotalInput === undefined;
    const matchesGuestSubtotal = (authoritativeSubtotal) => {
      const authoritativeCents = Math.round(authoritativeSubtotal * 100);
      if (!Number.isSafeInteger(authoritativeCents) || authoritativeCents <= 0) return false;
      if (legacySubtotalOmitted) return true;
      const validInput = typeof subtotalInput === 'number' ||
        (typeof subtotalInput === 'string' && subtotalInput.trim() !== '');
      return validInput && Math.round(subtotal * 100) === authoritativeCents;
    };
    const fingerprintForSubtotal = (orderSubtotal) => {
      const {delivery,deliveryPoint}=req.body;
      // The point is already signed by the historical fingerprint when it matches the delivery coordinates.
      const extraPoint=deliveryPoint != null && (deliveryPoint.lat !== delivery?.lat || deliveryPoint.lng !== delivery?.lng);
      const data = {cliente,itens,cupom,subtotal:orderSubtotal,delivery,descontoInformado,
        ...(extraPoint ? {deliveryPoint} : {})};
      if (recordsPaymentChoice) data.paymentMode = recordedPaymentMode;
      return crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
    };
    if (online || recordsPaymentChoice) {
      const key = req.body?.idempotencyKey;
      if(typeof key !== 'string' || !/^[a-zA-Z0-9_-]{16,100}$/.test(key)) throw paymentError('Identificador do pedido inválido.',400);
      if(online) assertOnlinePaymentAccess(checkoutIdentity.mode);
      if(online) paymentConfig=await checkoutPayments.config(lojaId);
      attemptScope = ownerUid || (guest?'guest:':'phone:')+checkoutIdentities.ref(identityToken).id;
      const orderKey = attemptScope+':'+lojaId+':'+key;
      paymentId=crypto.createHash('sha256').update(orderKey).digest('hex');
      if (!guest) paymentFingerprint = fingerprintForSubtotal(subtotal);
      orderRef=db.collection('lojas').doc(lojaId).collection('pedidos').doc(paymentId);
    }
    // Checkout storage is server-only. Order edits can update the operational
    // document without changing the original confirmation for this attempt.
    const confirmationRef = orderRef && db.doc('checkoutPayments/_confirmations/orders/'+paymentId);
    const confirmationScope = confirmationRef && hashForPrivacy(attemptScope);
    const orderId = await db.runTransaction(async (transaction) => {
      let fingerprint = paymentFingerprint;
      if(identityToken) {
        checkoutIdentity=await checkoutIdentities.read(identityToken,lojaId,transaction);
        if(checkoutIdentity.revision!==checkoutIdentityRevision) throw paymentError('A identificação do checkout mudou. Selecione novamente como continuar.',403);
        if(checkoutIdentity.mode===CHECKOUT_MODES.STRONG) checkoutIdentities.requireStrong(checkoutIdentity,ownerUid,cliente.id);
        else if((online || recordsPaymentChoice) && (ownerUid || (guest
          ? checkoutIdentity.mode!==CHECKOUT_MODES.GUEST || checkoutIdentity.legacyCustomerId!=null || checkoutIdentity.customerId!=null || checkoutIdentity.ownerUid!=null
          : checkoutIdentity.mode!==CHECKOUT_MODES.PHONE || checkoutIdentity.legacyCustomerId!==checkoutCustomerId))) throw paymentError('A identificação do checkout mudou. Selecione novamente como continuar.',403);
        if(checkoutIdentity.mode===CHECKOUT_MODES.PHONE && checkoutIdentity.legacyCustomerId) cliente.id=await customerRegistry.resolveId(checkoutIdentity.legacyCustomerId,transaction);
      }
      if (confirmationRef) {
        const confirmation = (await transaction.get(confirmationRef)).data();
        if (confirmation) {
          const {response} = confirmation;
          if (online || confirmation.schemaVersion !== 1 || confirmation.storeId !== lojaId ||
              confirmation.scope !== confirmationScope || confirmation.identityMode !== checkoutIdentity.mode ||
              response?.id !== paymentId || (guest && !matchesGuestSubtotal(response.subtotal)) ||
              confirmation.fingerprint !== (guest ? fingerprintForSubtotal(response.subtotal) : fingerprint)) {
            throw checkoutAttemptConflict();
          }
          assertFreightClaims(req.body,response,cliente.endereco==='Retirar na Loja');
          return response;
        }
      }
      if(recordsPaymentChoice) {
        const existing=await transaction.get(orderRef);
        if(existing.exists) {
          const saved=existing.data();
          if (!online && !existing.createTime?.isEqual(existing.updateTime)) {
            throw checkoutAttemptConflict('Já existe um pedido para esta tentativa. Consulte o pedido com a loja, pois a confirmação original não está disponível.');
          }
          // Older guest fingerprints used the requested subtotal, or zero on legacy omission.
          const sameAttempt = guest
            ? matchesGuestSubtotal(saved.subtotal) && (
              saved.checkoutFingerprint === fingerprintForSubtotal(saved.subtotal) ||
              saved.checkoutFingerprint === fingerprintForSubtotal(0) ||
              (!legacySubtotalOmitted && saved.checkoutFingerprint === fingerprintForSubtotal(subtotal)))
            : saved.checkoutFingerprint === fingerprint;
          if (!sameAttempt || saved.ownerUid !== ownerUid || saved.clienteId !== checkoutCustomerId) {
            throw checkoutAttemptConflict();
          }
          if (!online) {
            assertFreightClaims(req.body,saved,cliente.endereco==='Retirar na Loja');
            return checkoutOrderResponse(existing.id,saved);
          }
        }
      }
      if(online) {
        const prior=await transaction.get(db.collection('checkoutPayments').doc(paymentId));
        if(prior.exists) {
          if(prior.data().fingerprint!==fingerprint) throw paymentError('O pedido já foi enviado com outros dados. Consulte o pagamento pendente.');
          const savedOrder = await transaction.get(orderRef);
          if (!savedOrder.exists) throw paymentError('Pedido indisponível. Consulte o pagamento pendente.');
          assertFreightClaims(req.body, savedOrder.data(), cliente.endereco === 'Retirar na Loja');
          if(prior.data().ownerUid!==ownerUid || prior.data().storeId!==lojaId || savedOrder.data().clienteId!==checkoutCustomerId) throw paymentError('Pedido não autorizado.',403);
          transaction.update(prior.ref,{checkoutIdentity:{mode:checkoutIdentity.mode,contextPath:checkoutIdentities.ref(identityToken).path,revision:checkoutIdentity.revision,customerId:checkoutCustomerId},
            ...(!prior.get('returnAuthorization')?{returnAuthorization:returnAuthorization(identityToken,paymentId)}:{})});
          return prior.data().orderId;
        }
      }
      const pause = process.env.DEV_CHECKOUT_PAUSE;
      if (process.env.GCLOUD_PROJECT === 'crmdoceria-9959e' &&
          (pause === 'all' || (pause === 'legacy' && !requireAcceptedQuote))) {
        res.set('Cache-Control', 'no-store');
        throw Object.assign(
          paymentError(pause === 'legacy' ?
            'Atualize o cardápio nesta mesma aba, confira os valores e confirme novamente.' :
            'A confirmação está temporariamente pausada. Tente novamente nesta mesma aba.', 503),
          {code: 'CHECKOUT_PAUSED'}
        );
      }

      const storeConfigRef = getStoreConfigDoc(lojaId);
      const storeConfigSnap = await transaction.get(storeConfigRef);
      const storeConfig = storeConfigSnap.exists ? (storeConfigSnap.data() || {}) : null;
      assertStoreOpen(storeConfig);
      let savedAddress;
      if(req.body.checkoutAddressId) {
        savedAddress=await checkoutAddresses.resolve({token:identityToken,storeId:lojaId,
          id:req.body.checkoutAddressId,revision:req.body.checkoutAddressRevision,transaction});
        cliente.endereco=savedAddress.enderecoCompleto;
      }
      const pickup = cliente.endereco === 'Retirar na Loja';
      let point = pickup ? null : checkoutFreightPoint(savedAddress, req.body.deliveryPoint);
      if (!pickup && !savedAddress && req.body.deliveryPoint === undefined) {
        const { delivery } = req.body;
        if (delivery?.lat != null && delivery?.lng != null) point = { lat: delivery.lat, lng: delivery.lng };
      }
      const deliveryDestination = await validateDeliveryDestination({address: cliente.endereco, point});
      const freight = await quoteOrderFreight(
        transaction, lojaId, storeConfig, req.body, pickup,
        deliveryDestination?.address ?? cliente.endereco, deliveryDestination?.point,
      );
      const seenProducts=new Set();
      const stockUpdates = [];
      const validatedItems = [];
      let calculatedSubtotal = 0;

      for (const item of itens) {
        const produtoId = item?.produtoId || item?.id;
        const quantity = Number(item?.quantity || 0);
        if (!produtoId || !Number.isSafeInteger(quantity) || quantity <= 0 || seenProducts.has(String(produtoId))) {
          throw createHttpError(400, 'Item de pedido inválido.');
        }

        seenProducts.add(String(produtoId));
        const productRef = db.collection('lojas').doc(lojaId).collection('produtos').doc(String(produtoId));
        const productSnap = await transaction.get(productRef);

        if (!productSnap.exists) {
          throw createHttpError(404, `Produto ${produtoId} não encontrado.`);
        }

        const productData = productSnap.data() || {};
        const productStatus = productData.status || 'Ativo';
        if (productData.ativo === false || productStatus !== 'Ativo') {
          throw createHttpError(409, `Produto ${productData.nome || produtoId} não está disponível.`, 'PRODUCT_UNAVAILABLE');
        }

        const currentPrice = Number(productData.preco || 0);
        if (!Number.isFinite(currentPrice) || currentPrice < 0) {
          throw createHttpError(409, `Preço inválido para ${productData.nome || produtoId}.`, 'PRODUCT_PRICE_INVALID');
        }

        const clientPrice = Number(item?.preco || 0);
        if (Number.isFinite(clientPrice) && Math.abs(clientPrice - currentPrice) > 0.009) {
          throw createHttpError(
            409,
            `O preço de ${productData.nome || produtoId} mudou. Revise o carrinho antes de confirmar.`,
            'PRICE_CHANGED',
          );
        }

        if (typeof productData.estoque === 'number') {
          const newStock = productData.estoque - quantity;
          if (newStock < 0) {
            throw createHttpError(409, `Estoque insuficiente para ${productData.nome || produtoId}.`);
          }
          stockUpdates.push({ref: productRef, newStock, quantity});
        }

        calculatedSubtotal += currentPrice * quantity;
        validatedItems.push({
          produtoId: String(produtoId),
          nome: productData.nome || item?.nome || '',
          quantity,
          preco: Number(currentPrice.toFixed(2)),
        });
      }

      const subtotalFinal = Number(calculatedSubtotal.toFixed(2));
      if (!Number.isFinite(subtotalFinal) || subtotalFinal <= 0) {
        throw createHttpError(400, 'Subtotal do pedido inválido.');
      }

      if (guest ? !matchesGuestSubtotal(subtotalFinal) : Math.abs(subtotal - subtotalFinal) > 0.009) {
        throw createHttpError(
          409,
          'O subtotal mudou porque produtos foram atualizados. Revise o carrinho antes de confirmar.',
          'CART_CHANGED',
        );
      }
      if (guest) fingerprint = fingerprintForSubtotal(subtotalFinal);

      let cupomDocRef = null;
      let couponCode = '';
      let valorDesconto = 0;

      if (cupom?.codigo) {
        couponCode = normalizeCouponCode(cupom.codigo);
        if (!couponCode) {
          throw createHttpError(400, 'Cupom inválido.');
        }

        let cupomQuerySnap = await transaction.get(
          getStoreConfigCollection(lojaId, 'cupons').where('codigo', '==', couponCode).limit(1),
        );

        if (!cupomQuerySnap.empty) {
          cupomDocRef = cupomQuerySnap.docs[0].ref;
        } else if (cupom?.id) {
          const fallbackRef = getStoreConfigCollection(lojaId, 'cupons').doc(String(cupom.id));
          const fallbackSnap = await transaction.get(fallbackRef);
          if (fallbackSnap.exists && normalizeCouponCode(fallbackSnap.data()?.codigo) === couponCode) {
            cupomDocRef = fallbackRef;
          }
        }

        if (!cupomDocRef) {
          throw createHttpError(404, 'Cupom não encontrado.');
        }

        const cupomSnap = await transaction.get(cupomDocRef);
        const cupomData = cupomSnap.data() || {};
        if (cupomData.status !== 'Ativo') {
          throw createHttpError(400, 'Este cupom não está ativo.');
        }

        const usosAtuais = typeof cupomData.usos === 'number' ? cupomData.usos : 0;
        const limiteUso = Number(cupomData.limiteUso || 0);
        if (limiteUso > 0 && usosAtuais + Number(cupomData.reservados || 0) >= limiteUso) {
          throw createHttpError(400, 'Este cupom atingiu o limite de usos.');
        }

        const valorMinimo = Number(cupomData.valorMinimo || 0);
        if (valorMinimo > 0 && subtotalFinal < valorMinimo) {
          throw createHttpError(400, `O pedido mínimo para este cupom é de R$ ${valorMinimo.toFixed(2)}.`);
        }

        if (cupomData.tipoDesconto === 'percentual') {
          valorDesconto = Number(((subtotalFinal * Number(cupomData.valor || 0)) / 100).toFixed(2));
        } else {
          valorDesconto = Number(Number(cupomData.valor || 0).toFixed(2));
        }
      } else if (descontoInformado > 0) {
        throw createHttpError(400, 'Desconto informado sem cupom válido.');
      }

      const descontoFinal = cupomDocRef ? Math.min(subtotalFinal, Math.max(0,valorDesconto)) : 0;
      const total = totalWithFreight(subtotalFinal - descontoFinal, freight);
      if (!Number.isFinite(total) || total < 0) {
        throw createHttpError(400, 'Totais do pedido inválidos.');
      }

      if (requireAcceptedQuote) {
        const quote = req.body?.acceptedQuote;
        if (!['PICKUP', 'PRICED', 'AGREED_LATER'].includes(quote?.freightMode) ||
            !Number.isSafeInteger(quote.freightCents) || quote.freightCents < 0 ||
            !Number.isSafeInteger(quote.totalCents) || quote.totalCents < 0 ||
            !Number.isSafeInteger(quote.subtotalCents) || quote.subtotalCents < 0 ||
            !Number.isSafeInteger(quote.discountCents) || quote.discountCents < 0) {
          throw paymentError('Confira o frete e o total antes de confirmar o pedido.', 400);
        }
        const pickup = cliente.endereco === 'Retirar na Loja';
        const freightMode = pickup ? 'PICKUP' :
          freight.freteACombinar ? 'AGREED_LATER' : 'PRICED';
        if (typeof freight.freteACombinar !== 'boolean' || quote.freightMode !== freightMode ||
            quote.freightCents !== Math.round(totalWithFreight(0, freight) * 100) ||
            quote.totalCents !== Math.round(total * 100) ||
            quote.subtotalCents !== Math.round(subtotalFinal * 100) ||
            quote.discountCents !== Math.round(descontoFinal * 100)) {
          throw Object.assign(
            paymentError('O frete ou o total mudou. Confira os valores e confirme novamente.', 409),
            {code: 'CHECKOUT_QUOTE_CHANGED'}
          );
        }
      }

      let clienteRef = null;
      let clienteSnap = null;
      if (cliente?.id) {
        clienteRef = getClientsCollection().doc(String(cliente.id));
        clienteSnap = await transaction.get(clienteRef);
      }

      if ((online || explicitPaymentMode) && !guest && (!clienteSnap?.exists || clienteRef.id!==checkoutCustomerId || (checkoutIdentity.mode===CHECKOUT_MODES.STRONG ? !ownsCustomer(clienteSnap.data(),ownerUid) : hashForPrivacy(normalizePhoneNumber(clienteSnap.data().telefone))!==checkoutIdentity.phoneRecordHash))) throw paymentError('Cadastro de cliente não autorizado para este checkout.',403);
      if (checkoutIdentity.mode===CHECKOUT_MODES.STRONG && clienteSnap?.data()?.authOwnerUid && !ownsCustomer(clienteSnap.data(),ownerUid)) throw paymentError('Entre na conta vinculada ao cadastro.',403);
      const customerCoupons=couponCode && clienteSnap?.exists?await customerRegistry.couponState(clienteRef.id,transaction):null;
      if (online && customerCoupons?.used.includes(couponCode)) throw paymentError('Você já utilizou este cupom.');
      if (couponCode && customerCoupons?.reserved.includes(couponCode)) throw paymentError('Este cupom está reservado em outro pedido.');
      if (!orderRef) orderRef = db.collection('lojas').doc(lojaId).collection('pedidos').doc();
      if(online) {
        transaction.set(db.collection('checkoutPayments').doc(paymentId),{
          orderId:orderRef.id,orderPath:orderRef.path,storeId:lojaId,ownerUid,fingerprint,
          checkoutIdentity:{mode:checkoutIdentity.mode,contextPath:checkoutIdentities.ref(identityToken).path,revision:checkoutIdentity.revision,customerId:checkoutCustomerId},
          payment_status:'PENDING',amount:cents(total),...paymentConfig,
          returnAuthorization:returnAuthorization(identityToken,paymentId),
          expiresAt:admin.firestore.Timestamp.fromMillis(Date.now()+RESERVATION_MS),
          reservation:{state:'HELD',stock:stockUpdates.map(s=>({path:s.ref.path,quantity:s.quantity})),
            couponPath:cupomDocRef?.path || null,couponCode,
            customerPath:cupomDocRef && clienteSnap?.exists ? clienteRef.path : null},
          ...paymentPrefill(paymentConfig,guest ? {nome:cliente.nome,telefone:cliente.telefone} : checkoutIdentity.mode===CHECKOUT_MODES.STRONG ? clienteSnap.data() : {nome:cliente.nome,telefone:clienteSnap.data().telefone,normalizedPhone:clienteSnap.data().normalizedPhone},req.body.delivery,buyerEmail),
          createdAt:FieldValue.serverTimestamp()
        });
      }
      if(explicitPaymentMode && checkoutIdentity.mode===CHECKOUT_MODES.STRONG && clienteSnap?.exists)grantCustomerRelationship({db,tx:transaction,storeId:lojaId,customerId:clienteRef.id,source:'STRONG_CHECKOUT',evidenceRef:orderRef.path});
      const order = {
        lojaId,
        checkoutIdentity:{mode:checkoutIdentity.mode,...(checkoutIdentity.mode===CHECKOUT_MODES.PHONE && checkoutIdentity.legacyCustomerId ? {legacyClientId:checkoutIdentity.legacyCustomerId} : {}),
          ...(deliveryDestination ? {deliveryDestination} : {})},
        clienteId: cliente.id || null,
        clienteNome: cliente.nome,
        clienteEndereco: deliveryDestination?.address ?? (cliente.endereco || ''),
        telefone: cliente.telefone,
        whatsappConfirmation,
        formaPagamento: guest ? 'A combinar' : explicitPaymentMode ? (online ? 'Online' : 'A combinar') : pagamento.forma || pagamento.formaPagamento || '',
        ...(recordsPaymentChoice ? {paymentMode:recordedPaymentMode,paymentMethod:null,...(!online ? {paymentStatus:'PENDING'} : {}),ownerUid,checkoutFingerprint:fingerprint} : {}),
        itens: validatedItems,
        subtotal: subtotalFinal,
        desconto: descontoFinal,
        ...freight,
        total,
        cupom: cupomDocRef ? {codigo: couponCode, valorDesconto: descontoFinal} : null,
        status: online ? 'Aguardando pagamento' : status,
        ...(online ? {order_status:'PENDING',payment_status:'PENDING',paymentId,ownerUid} : {}),
        origem,
        createdAt: FieldValue.serverTimestamp(),
      };
      transaction.set(orderRef, order);
      const response = checkoutOrderResponse(orderRef.id, order);
      if (confirmationRef && !online) {
        transaction.create(confirmationRef, {
          schemaVersion: 1,
          storeId: lojaId,
          scope: confirmationScope,
          identityMode: checkoutIdentity.mode,
          fingerprint,
          response,
        });
      }

      for (const stockUpdate of stockUpdates) {
        transaction.update(stockUpdate.ref, {estoque: stockUpdate.newStock});
      }

      if (cupomDocRef) {
        transaction.set(cupomDocRef, {[online ? 'reservados' : 'usos']: FieldValue.increment(1)}, {merge: true});

        if (clienteRef && clienteSnap?.exists) {
          transaction.set(clienteRef, {
            [online ? 'cuponsReservados' : 'cuponsUsados']: FieldValue.arrayUnion(couponCode),
            atualizadoEm: FieldValue.serverTimestamp(),
          }, {merge: true});
        }
      }

      return response;
    });

    if(online) {
      res.set('Cache-Control','no-store');
      return res.status(200).json({ok:true,...await checkoutPayments.start(paymentId,ownerUid,{token:identityToken,revision:checkoutIdentity.revision}),paymentReturnToken:returnToken(identityToken,paymentId),whatsappPhoneStatus:whatsappConfirmation.phoneStatus});
    }
    if (legacyRoute) return res.status(201).json({id: orderId.id});
    return res.status(200).json({ok: true, ...orderId});
  } catch (error) {
    if(!['CUSTOMER_PHONE_INVALID','GUEST_PIX_ONLY_UNAVAILABLE'].includes(error?.code))logger.error('Erro ao confirmar checkout:', error);
    const statusCode = Number(error?.httpStatus) || 500;
    const payload = {
      ok: false,
      message: error?.message || 'Erro ao confirmar pedido.',
    };
    if (error?.code) payload.code = error.code;
    return res.status(statusCode).json(payload);
  }
}

// Rota para calcular frete
app.post("/frete/calcular", async (req, res) => {
	const lojaId = requireStoreId(req, res);
    if (!lojaId) return;
    try {
        const { clienteLat, clienteLng } = req.body;
        const savedAddress=req.body.checkoutAddressId ? await checkoutAddresses.resolve({
            token:req.body.checkoutIdentityToken,storeId:lojaId,id:req.body.checkoutAddressId,
            revision:req.body.checkoutAddressRevision,
        }) : null;
        const freteConfig = await loadStoreFreightConfig({db, storeId: lojaId});
        const address = savedAddress?.enderecoCompleto || req.body.clienteEndereco;
        const point = checkoutFreightPoint(savedAddress, req.body.deliveryPoint);
        // The map step may request a preliminary quote before the address form is complete.
        const validatePoint = point != null && (savedAddress || Object.hasOwn(req.body, 'clienteEndereco'));
        if (validatePoint && !savedAddress) await checkoutIdentities.read(req.body.checkoutIdentityToken, lojaId);
        const destination = validatePoint ? await validateDeliveryDestination({address, point}) : null;
        if (freteConfig.freteACombinar === true) {
            return res.status(200).json({...quoteFreight({config: freteConfig}), distanciaKm: null});
        }
        if (savedAddress || req.body.deliveryPoint != null || Object.prototype.hasOwnProperty.call(req.body, 'clienteEndereco')) {
            const distanciaKm = await resolveFreightDistance({
                config: freteConfig,
                address: destination?.address ?? address,
                point: destination?.point ?? point,
            });
            return res.status(200).json({...quoteFreight({config: freteConfig, distanceKm: distanciaKm}), distanciaKm});
        }
        const {lat: lojaLat, lng: lojaLng} = validateFreightCoordinates(freteConfig);
        if (req.body?.distanciaKm != null) {
            return res.status(200).json({
                ...quoteFreight({config: freteConfig, distanceKm: req.body.distanciaKm}),
                distanciaKm: Number(req.body.distanciaKm),
            });
        }
        try {
            validateFreightCoordinates({lat: clienteLat, lng: clienteLng});
        } catch (error) {
            return res.status(400).json({message: 'Confirme novamente o endereço para calcular o frete.'});
        }

        // eslint-disable-next-line no-inner-declarations -- ES2015 block-scoped helper, supported by Node 22.
        function getDistance(lat1, lon1, lat2, lon2) {
            const R = 6371; // Raio da Terra em km
            const dLat = (lat2 - lat1) * Math.PI / 180;
            const dLon = (lon2 - lon1) * Math.PI / 180;
            const a =
                Math.sin(dLat / 2) * Math.sin(dLat / 2) +
                Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
                Math.sin(dLon / 2) * Math.sin(dLon / 2);
            const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
            return R * c;
        }

        const distanciaKm = getDistance(lojaLat, lojaLng, clienteLat, clienteLng);
        return res.status(200).json({
            ...quoteFreight({config: freteConfig, distanceKm: distanciaKm}),
            distanciaKm,
        });

    } catch (error) {
        logger.error("Erro ao calcular frete:", error);
        return res.status(error.httpStatus || 400).json({message: req.body.checkoutAddressId ? 'Não foi possível validar este endereço. Selecione-o novamente.' : error.message || 'Erro ao calcular frete.'});
    }
});


// Rota para verificar cupom
app.post("/cupons/verificar", async (req, res) => {
    const { codigo, totalCarrinho } = req.body;
    const lojaId = requireStoreId(req, res);
    if (!lojaId) return;
    try {
        const cupomCodigo = codigo.toUpperCase();
        const cuponsCollection = getStoreConfigCollection(lojaId, 'cupons');
        let cupom = null;
        let legacyCupomFound = false;

        const newPathSnapshot = await cuponsCollection.where('codigo', '==', cupomCodigo).limit(1).get();
        if (!newPathSnapshot.empty) {
            const docSnap = newPathSnapshot.docs[0];
            cupom = { id: docSnap.id, ...docSnap.data() };
        }

        if (!cupom) {
            const legacyConfigDoc = await getLegacyConfigDoc(lojaId, 'cupons').get();
            if (legacyConfigDoc.exists) {
                const data = legacyConfigDoc.data() || {};
                const possibleLists = [data.lista, data.cupons, data.items];

                for (const list of possibleLists) {
                    if (Array.isArray(list)) {
                        cupom = list.find((item) => item?.codigo?.toUpperCase && item.codigo.toUpperCase() === cupomCodigo);
                    }
                    if (cupom) break;
                }

                if (!cupom && typeof data === 'object' && data !== null) {
                    const directCupom = data[cupomCodigo] || data[cupomCodigo.toLowerCase()];
                    if (directCupom && typeof directCupom === 'object') {
                        cupom = { codigo: cupomCodigo, ...directCupom };
                    }
                }

                legacyCupomFound = Boolean(cupom);
            }
        }

        if (!cupom) {
            const legacyDoc = await getLegacyInfoDoc(lojaId).get();
            const legacyCupons = legacyDoc.data()?.cupons;
            if (Array.isArray(legacyCupons)) {
                cupom = legacyCupons.find((item) => item?.codigo?.toUpperCase && item.codigo.toUpperCase() === cupomCodigo) || null;
                legacyCupomFound = Boolean(cupom);
            }
        }

        if (!cupom) {
            return res.status(404).json({ valido: false, mensagem: "Cupom não encontrado." });
        }

        if (legacyCupomFound) {
            const targetId = cupom.id || cupomCodigo.toLowerCase();
            const { id, ...cupomData } = cupom;
            await cuponsCollection.doc(targetId).set({ ...cupomData, codigo: cupomCodigo }, { merge: true });
            cupom = { ...cupomData, codigo: cupomCodigo, id: targetId };
        }

        if (cupom.status !== "Ativo") {
            return res.status(400).json({ valido: false, mensagem: "Este cupom não está ativo." });
        }
        const usosAtuais = typeof cupom.usos === 'number' ? cupom.usos : 0;
        if (cupom.limiteUso && usosAtuais >= cupom.limiteUso) {
            return res.status(400).json({ valido: false, mensagem: "Este cupom atingiu o limite de usos." });
        }
        if (cupom.valorMinimo && totalCarrinho < cupom.valorMinimo) {
            return res.status(400).json({ valido: false, mensagem: `O pedido mínimo para este cupom é de R$ ${cupom.valorMinimo.toFixed(2)}.` });
        }
        
        let valorDesconto = 0;
        if (cupom.tipoDesconto === 'percentual') {
            valorDesconto = (totalCarrinho * cupom.valor) / 100;
        } else {
            valorDesconto = cupom.valor;
        }
        
        cupom.valorDesconto = parseFloat(valorDesconto.toFixed(2));

        res.status(200).json({ valido: true, cupom });

    } catch (error) {
        logger.error("Erro ao verificar cupom:", error);
        res.status(500).send("Erro ao verificar cupom.");
    }
});




exports.lookupClientByPhone = onCall({ cors: LOOKUP_CLIENT_ALLOWED_ORIGINS }, async (request) => {
  try {
    const rawPhone = request.data?.telefone;
    const lojaId = typeof request.data?.lojaId === 'string' ? request.data.lojaId.trim() : '';

    const normalizedPhone = normalizePhoneNumber(rawPhone);
    if (!normalizedPhone) {
      throw new HttpsError('invalid-argument', 'Telefone inválido.');
    }

    if (!lojaId) {
      throw new HttpsError('invalid-argument', 'lojaId é obrigatório.');
    }

    const storeDoc = await getStoreRef(lojaId).get();
    if (!storeDoc.exists) {
      throw new HttpsError('permission-denied', 'Loja inválida para consulta.');
    }

    const rawIp = request.rawRequest?.headers?.['x-forwarded-for'] || request.rawRequest?.ip || 'unknown';
    const callerIdentity = `${rawIp}`.split(',')[0].trim() || 'anonymous';
    const callerKeyHash = hashForPrivacy(callerIdentity);
    const phoneHash = hashForPrivacy(normalizedPhone);

    await enforcePhoneLookupRateLimit({callerKeyHash, phoneHash});

    const found = await findClientByNormalizedPhone(normalizedPhone);

    const auditPayload = {
      action: 'lookupClientByPhone',
      callerKeyHash,
      phoneHash,
      lojaId,
      found: Boolean(found),
      createdAt: FieldValue.serverTimestamp(),
    };

    const checkoutIdentity=await checkoutIdentities.select({token:request.data?.checkoutIdentityToken,
      storeId:lojaId,mode:CHECKOUT_MODES.PHONE,legacyCustomerId:found?.id || null,phone:normalizedPhone,
      phoneRecordHash:found?hashForPrivacy(normalizePhoneNumber(found.data?.telefone)):null,expectedRevision:request.data?.checkoutIdentityRevision});
    if (!found) {
      await db.collection('auditLogs').add({
        ...auditPayload,
        outcome: 'not-found',
      });
      return {found:false,checkoutIdentity};
    }

    await db.collection('auditLogs').add({
      ...auditPayload,
      outcome: 'success',
      clientId: found.id,
    });

    return {
      found:true,
      checkoutIdentity,
      clientId:'legacy_'+hashForPrivacy(checkoutIdentity.token),
      client:{nome:abbreviateName(found.data?.nome),nomeAbreviado:abbreviateName(found.data?.nome),
        enderecos:addressOptions(checkoutIdentity.token,found.id,found.data?.enderecos)},
    };
  } catch (error) {
    logger.error('lookupClientByPhone failed', {
      code: error?.code || null,
      message: error?.message || 'Erro desconhecido',
      stack: error?.stack || null,
      hasAuth: Boolean(request.auth?.uid),
      lojaId: request.data?.lojaId || null,
    });

    if (error instanceof HttpsError) {
      throw error;
    }

    if(error.httpStatus) throw new HttpsError(error.httpStatus===503?'unavailable':'failed-precondition',error.message);
    throw new HttpsError('internal', 'Não foi possível buscar o cliente agora. Tente novamente.');
  }
});


exports.updateClientProfile = customerSelfCall(async (request) => {
  try {
    const lojaId = typeof request.data?.lojaId === 'string' ? request.data.lojaId.trim() : '';
    const clientId = typeof request.data?.clientId === 'string' && request.data.clientId.trim() ? await customerRegistry.resolveId(request.data.clientId.trim()) : '';
    const nome = typeof request.data?.nome === 'string' ? request.data.nome.trim() : '';
    const aniversario = typeof request.data?.aniversario === 'string' ? request.data.aniversario.trim() : '';

    if(!request.auth?.uid || !await canManageClient({...request.auth.token,uid:request.auth.uid},lojaId,clientId)) throw new HttpsError('permission-denied','Entre na conta vinculada a este cadastro.');

    if (!lojaId) {
      throw new HttpsError('invalid-argument', 'lojaId é obrigatório.');
    }

    if (!clientId) {
      throw new HttpsError('invalid-argument', 'clientId é obrigatório.');
    }

    if (!nome) {
      throw new HttpsError('invalid-argument', 'nome é obrigatório.');
    }

    if (!aniversario) {
      throw new HttpsError('invalid-argument', 'aniversario é obrigatório.');
    }

    const clientRef = getClientsCollection().doc(clientId);
    const clientSnap = await clientRef.get();

    if (clientSnap.data()?.authOwnerUid && !ownsCustomer(clientSnap.data(),request.auth?.uid)) throw new HttpsError('permission-denied', 'Entre na conta vinculada a este cadastro.');
    if (!clientSnap.exists) {
      throw new HttpsError('not-found', 'Cliente não encontrado.');
    }

    await clientRef.update({
      nome,
      aniversario,
      lojaId,
      lojasVisitadas: FieldValue.arrayUnion(lojaId),
      atualizadoEm: FieldValue.serverTimestamp(),
    });

    const updatedClientSnap = await clientRef.get();
    const updatedClientData = updatedClientSnap.data() || {};

    return {
      clientId,
      client: buildSafeClientPayload(updatedClientData),
    };
  } catch (error) {
    logger.error('updateClientProfile failed', {
      code: error?.code || null,
      message: error?.message || 'Erro desconhecido',
      clientId: request.data?.clientId || null,
      lojaId: request.data?.lojaId || null,
    });

    if (error instanceof HttpsError) {
      throw error;
    }

    throw new HttpsError('internal', 'Não foi possível atualizar o perfil agora. Tente novamente.');
  }
});

exports.addClientAddress = customerSelfCall(async (request) => {
  try {
    const clientId = typeof request.data?.clientId === 'string' && request.data.clientId.trim() ? await customerRegistry.resolveId(request.data.clientId.trim()) : '';
    const lojaId = typeof request.data?.lojaId === 'string' ? request.data.lojaId.trim() : '';
    const incomingAddress = request.data?.address;
    const address = incomingAddress && typeof incomingAddress === 'object' ? incomingAddress : null;

    if (!clientId || !lojaId || !address) {
      throw new HttpsError('invalid-argument', 'Parâmetros obrigatórios ausentes.');
    }

    if(!request.auth?.uid || !await canManageClient({...request.auth.token,uid:request.auth.uid},lojaId,clientId)) throw new HttpsError('permission-denied','Confirme seu telefone para gerenciar endereços.');

    const storeDoc = await getStoreRef(lojaId).get();
    if (!storeDoc.exists) {
      throw new HttpsError('permission-denied', 'Loja inválida para atualização.');
    }

    const allowedAddress = {
      enderecoCompleto: typeof address.enderecoCompleto === 'string' ? address.enderecoCompleto.trim() : '',
      nickname: typeof address.nickname === 'string' ? address.nickname.trim() : '',
      referencia: typeof address.referencia === 'string' ? address.referencia.trim() : '',
      complemento: typeof address.complemento === 'string' ? address.complemento.trim() : '',
      semNumero: Boolean(address.semNumero),
      isDefault: Boolean(address.isDefault),
      localizacaoFrequente: Boolean(address.localizacaoFrequente),
      criadoEm: typeof address.criadoEm === 'string' && address.criadoEm.trim() ? address.criadoEm.trim() : new Date().toISOString(),
    };

    const lat = Number(address.lat);
    const lng = Number(address.lng);
    if (!allowedAddress.enderecoCompleto || !allowedAddress.nickname || !Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new HttpsError('invalid-argument', 'Dados de endereço inválidos.');
    }

    allowedAddress.lat = lat;
    allowedAddress.lng = lng;

    const clientRef = getClientsCollection().doc(clientId);
    const clientSnap = await clientRef.get();
    if (clientSnap.data()?.authOwnerUid && !ownsCustomer(clientSnap.data(),request.auth?.uid)) throw new HttpsError('permission-denied', 'Entre na conta vinculada a este cadastro.');
    if (!clientSnap.exists) {
      throw new HttpsError('not-found', 'Cliente não encontrado.');
    }

    await clientRef.update({
      enderecos: FieldValue.arrayUnion(allowedAddress),
      lojasVisitadas: FieldValue.arrayUnion(lojaId),
      lojaId,
      atualizadoEm: FieldValue.serverTimestamp(),
    });

    return {success: true, address: allowedAddress};
  } catch (error) {
    logger.error('addClientAddress failed', {
      code: error?.code || null,
      message: error?.message || 'Erro desconhecido',
      clientId: request.data?.clientId || null,
      lojaId: request.data?.lojaId || null,
    });

    if (error instanceof HttpsError) {
      throw error;
    }

    throw new HttpsError('internal', 'Não foi possível salvar o endereço agora. Tente novamente.');
  }
});

const getSaoPauloPointNow = () => {
  const now = new Date();
  const parts = new Intl.DateTimeFormat('pt-BR', {
    timeZone: DEFAULT_STORE_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now).reduce((acc, part) => {
    if (part.type !== 'literal') acc[part.type] = part.value;
    return acc;
  }, {});
  return {
    now,
    dayKey: `${parts.year}-${parts.month}-${parts.day}`,
    competenciaKey: `${parts.year}-${parts.month}`,
    timeLabel: `${parts.hour === '24' ? '00' : parts.hour}:${parts.minute}`,
  };
};

const pointPayloadForType = (type, timeLabel, coords, address) => {
  const cleanAddress = typeof address === 'string' ? address.trim() : '';
  const location = coords && Number.isFinite(Number(coords.latitude)) && Number.isFinite(Number(coords.longitude))
    ? {
        latitude: Number(coords.latitude),
        longitude: Number(coords.longitude),
        capturedAt: typeof coords.capturedAt === 'string' ? coords.capturedAt : new Date().toISOString(),
      }
    : null;
  return {
    entrada: {
      horaEntrada: timeLabel,
      localizacaoEntrada: location,
      localizacaoEntradaEndereco: cleanAddress,
    },
    almoco_inicio: {
      horaAlmocoSaida: timeLabel,
    },
    almoco_fim: {
      horaAlmocoRetorno: timeLabel,
    },
    saida: {
      horaSaida: timeLabel,
      localizacaoSaida: location,
      localizacaoSaidaEndereco: cleanAddress,
    },
  }[type] || null;
};

const getPointEventState = (events = []) => {
  let state = 'sem_periodo';
  events.forEach((event) => {
    if (event.tipo === 'entrada') state = 'trabalhando';
    if (event.tipo === 'almoco_inicio') state = 'almoco';
    if (event.tipo === 'almoco_fim') state = 'trabalhando';
    if (event.tipo === 'saida') state = 'sem_periodo';
  });
  return state;
};

const validatePointTransition = (type, current = {}, timeLabel = '') => {
  const events = getPointEvents(current);
  const state = getPointEventState(events);
  const currentMinutes = pointTimeToMinutes(timeLabel);
  const lastEvent = events[events.length - 1];
  const lastMinutes = pointTimeToMinutes(lastEvent?.hora);
  if (currentMinutes !== null && lastMinutes !== null && currentMinutes <= lastMinutes) {
    throw new HttpsError('failed-precondition', 'O novo horário deve ser posterior à última batida registrada.');
  }
  if (type === 'entrada') {
    if (state !== 'sem_periodo') {
      throw new HttpsError('already-exists', 'Já existe um período de trabalho aberto.');
    }
    return;
  }
  if (type === 'almoco_inicio') {
    if (state !== 'trabalhando') {
      throw new HttpsError('failed-precondition', 'Registre a entrada antes do início do almoço.');
    }
    return;
  }
  if (type === 'almoco_fim') {
    if (state !== 'almoco') {
      throw new HttpsError('failed-precondition', 'Registre o início do almoço antes do retorno.');
    }
    return;
  }
  if (type === 'saida') {
    if (state === 'almoco') {
      throw new HttpsError('failed-precondition', 'Registre o retorno do almoço antes da saída.');
    }
    if (state !== 'trabalhando') {
      throw new HttpsError('failed-precondition', 'Registre uma entrada antes da saída.');
    }
    return;
  }
  throw new HttpsError('invalid-argument', 'Tipo de registro de ponto inválido.');
};

const buildPointWorkPeriodsFromEvents = (events = []) => {
  const periods = [];
  let openEvent = null;
  events.forEach((event) => {
    if (event.tipo === 'entrada' || event.tipo === 'almoco_fim') {
      openEvent = event;
      return;
    }
    if ((event.tipo === 'saida' || event.tipo === 'almoco_inicio') && openEvent) {
      const interval = toPointInterval(openEvent.hora, event.hora);
      if (interval) {
        periods.push({
          id: `${openEvent.id || openEvent.registradoEm}_${event.id || event.registradoEm}`,
          horaInicio: openEvent.hora,
          horaFim: event.hora,
          origem: openEvent.origem || 'funcionaria',
          entradaBatidaId: openEvent.id || '',
          saidaBatidaId: event.id || '',
          ativo: true,
        });
      }
      openEvent = null;
    }
  });
  return periods;
};

exports.registerEmployeePoint = onCall({timeoutSeconds: 60}, async (request) => {
  const uid = request.auth?.uid;
  const lojaId = String(request.data?.lojaId || '').trim();
  const type = String(request.data?.type || '').trim();
  const {profile} = await verifyPointStoreAccess(uid, lojaId);
  const employeeSchedule = sanitizeEmployeeWorkSchedule(profile.jornadaTrabalho || profile.escalaTrabalho || profile.workSchedule);
  const {now, dayKey, competenciaKey, timeLabel} = getSaoPauloPointNow();
  const pontosRef = db.collection('lojas').doc(lojaId).collection('pontos');
  const punchAuditRef = db.collection('lojas').doc(lojaId).collection('pontosAuditoria').doc();
  const fallbackRecordRef = pontosRef.doc(`${uid}_${dayKey}`);
  const timestamp = FieldValue.serverTimestamp();
  const actionMap = {
    entrada: 'entrada',
    almoco_inicio: 'início do almoço',
    almoco_fim: 'retorno do almoço',
    saida: 'saída',
  };
  const actionPayload = pointPayloadForType(type, timeLabel, request.data?.coords || null, request.data?.address || '');
  if (!actionPayload) {
    throw new HttpsError('invalid-argument', 'Tipo de registro de ponto inválido.');
  }

  let responseRecord = null;
  let responseRecordId = fallbackRecordRef.id;
  await db.runTransaction(async (transaction) => {
    const existingQuery = pontosRef
      .where('funcionarioId', '==', uid)
      .where('dia', '==', dayKey)
      .where('competencia', '==', competenciaKey);
    const querySnap = await transaction.get(existingQuery);
    const recordRef = querySnap.empty ? fallbackRecordRef : querySnap.docs[0].ref;
    const recordSnap = querySnap.empty ? await transaction.get(recordRef) : querySnap.docs[0];
    const existingData = recordSnap.exists ? recordSnap.data() || {} : {};
    if (isAdministrativePointRecord(existingData)) {
      throw new HttpsError('failed-precondition', 'Este dia possui um lançamento administrativo. Solicite o ajuste a um gestor autorizado.');
    }
    validatePointTransition(type, existingData, timeLabel);
    const legacyPayload = Object.entries(actionPayload).reduce((acc, [field, value]) => {
      if (existingData[field] === undefined || existingData[field] === null || existingData[field] === '') {
        acc[field] = value;
      }
      return acc;
    }, {});
    const previousEvents = getPointEvents(existingData).map((event, index) => ({
      ...event,
      id: event.id || `legado_${index}_${event.tipo}_${event.hora}`,
      origem: event.origem || 'funcionaria',
    }));
    const pointEvent = {
      id: `${now.getTime()}_${type}`,
      tipo: type,
      descricao: actionMap[type],
      hora: timeLabel,
      origem: 'funcionaria',
      funcionarioId: uid,
      registradoEm: now.toISOString(),
      localizacao: actionPayload.localizacaoEntrada || actionPayload.localizacaoSaida || null,
      endereco: actionPayload.localizacaoEntradaEndereco || actionPayload.localizacaoSaidaEndereco || '',
    };
    const nextEvents = [...previousEvents, pointEvent];
    const nextWorkPeriods = buildPointWorkPeriodsFromEvents(nextEvents);

    const baseData = {
      funcionarioId: uid,
      funcionarioNome: profile.nome || profile.name || profile.email || 'Colaborador',
      dia: dayKey,
      data: admin.firestore.Timestamp.fromDate(now),
      horaEntrada: '',
      horaSaida: '',
      horaAlmocoSaida: '',
      horaAlmocoRetorno: '',
      localizacaoEntrada: null,
      localizacaoEntradaEndereco: '',
      localizacaoSaida: null,
      localizacaoSaidaEndereco: '',
      irregularidade: '',
      qtde: '',
      bancoHoras: '',
      bancoHorasMinutes: 0,
      horaExtra: '',
      horaExtraMinutes: 0,
      almocoNaoRegistradoBancoHoras: 0,
      justificativa: '',
      competencia: competenciaKey,
      empresaId: lojaId,
      jornadaTrabalho: employeeSchedule,
      historicoAlteracoes: [],
      createdAt: timestamp,
    };
    const mergedRecord = {
      ...(recordSnap.exists ? {} : baseData),
      ...existingData,
      jornadaTrabalho: existingData.jornadaTrabalho || employeeSchedule,
      ...legacyPayload,
      batidas: nextEvents,
      periodosTrabalho: nextWorkPeriods,
      updatedAt: timestamp,
    };
    const dailyRecords = querySnap.docs
      .map((document) => document.ref.path === recordRef.path ? mergedRecord : document.data())
      .concat(querySnap.empty ? [mergedRecord] : []);
    const calculationRecord = consolidatePointRecordsForCalculation(dailyRecords, mergedRecord);
    const statusPatch = pointStatusPatch(calculationRecord);
    const summary = calculatePointSummary(calculationRecord);
    const balanceDistribution = calculatePointBalanceDistribution(calculationRecord, summary);
    const updateData = {
      ...(recordSnap.exists ? {} : baseData),
      ...legacyPayload,
      batidas: nextEvents,
      periodosTrabalho: nextWorkPeriods,
      ...statusPatch,
      irregularidade: statusPatch.inconsistente ? 'Pendente de ajuste' : summary.irregularidade,
      qtde: statusPatch.inconsistente ? '' : summary.workedLabel,
      bancoHoras: statusPatch.inconsistente ? '' : balanceDistribution.bancoHoras,
      bancoHorasMinutes: statusPatch.inconsistente ? 0 : balanceDistribution.bancoHorasMinutes,
      horaExtra: statusPatch.inconsistente ? '' : balanceDistribution.horaExtra,
      horaExtraMinutes: statusPatch.inconsistente ? 0 : balanceDistribution.horaExtraMinutes,
      almocoNaoRegistradoBancoHoras: statusPatch.inconsistente ? 0 : balanceDistribution.almocoNaoRegistradoBancoHoras,
      jornadaTrabalho: mergedRecord.jornadaTrabalho,
      updatedAt: timestamp,
      historicoRegistros: FieldValue.arrayUnion(pointEvent),
    };
    transaction.set(recordRef, updateData, {merge: true});
    transaction.set(punchAuditRef, {
      tipo: 'batida_funcionaria',
      acao: 'criado',
      origem: 'funcionaria',
      pontoId: recordRef.id,
      lojaId,
      funcionarioId: uid,
      funcionarioNome: profile.nome || profile.name || profile.email || 'Colaborador',
      dia: dayKey,
      tipoBatida: type,
      horario: timeLabel,
      valorAnterior: previousEvents[previousEvents.length - 1] || null,
      valorNovo: pointEvent,
      justificativa: '',
      gestorId: '',
      gestor: '',
      criadoEm: timestamp,
      data: now.toISOString(),
    });
    responseRecordId = recordRef.id;
    responseRecord = {
      ...calculationRecord,
      ...statusPatch,
      irregularidade: updateData.irregularidade,
      qtde: updateData.qtde,
      bancoHoras: updateData.bancoHoras,
      bancoHorasMinutes: updateData.bancoHorasMinutes,
      horaExtra: updateData.horaExtra,
      horaExtraMinutes: updateData.horaExtraMinutes,
      almocoNaoRegistradoBancoHoras: updateData.almocoNaoRegistradoBancoHoras,
      id: recordRef.id,
    };
  });

  return {
    ok: true,
    recordId: responseRecordId,
    record: responseRecord,
    inconsistent: Boolean(responseRecord?.inconsistente),
    message: responseRecord?.inconsistente
      ? 'Saída registrada sem entrada correspondente. Este ponto necessita de análise ou ajuste.'
      : `Ponto de ${actionMap[type]} registrado com sucesso!`,
  };
});

// Exporta o app Express como uma Cloud Function HTTP
exports.api = onRequest(app);

// Existing callable name retained; all store writes now enforce strict OWNER.
exports.createStore = onCall(request => storeManagement.write({...request,data:{...request.data,action:'CREATE'}}));

// --- FUNÇÕES CHAMÁVEIS (CALLABLE FUNCTIONS) PARA GERENCIAMENTO DE USUÁRIOS ---

// Lista todos os usuários
exports.listAllUsers = onCall(async (request) => {
    const requester = await verifyManagementAccess(request.auth?.uid);
    try {
        const listUsersResult = await auth.listUsers(1000);
        const usersFromAuth = listUsersResult.users;
        const usersFromFirestoreSnap = await db.collection("users").get();
        const usersDataFromFirestore = {};
        usersFromFirestoreSnap.forEach((doc) => {
            usersDataFromFirestore[doc.id] = doc.data();
        });
        const statusMetadataSnap = await db.collection('userStatusMetadata').get();
        const statusMetadata = {};
        statusMetadataSnap.forEach((doc) => {
            statusMetadata[doc.id] = doc.data();
        });

        const customProfilesSnap = await db.collection('customProfiles').get();
        const customProfiles = {};
        customProfilesSnap.forEach((doc) => {
            customProfiles[doc.id] = doc.data();
        });

        const combinedUsers = await Promise.all(usersFromAuth.map(async (userRecord) => {
            const firestoreData = usersDataFromFirestore[userRecord.uid] || {};
            const privateStatusData = statusMetadata[userRecord.uid] || {};
            const storedProfile = customProfiles[userRecord.uid];
            const role = firestoreData.role
                ? normalizeRole(firestoreData.role)
                : (storedProfile?.role ? normalizeRole(storedProfile.role) : ROLE_CLIENT);
            const lojaIds = extractStoreIds(firestoreData);
            const lojaId = lojaIds[0] || null;
            const ensuredProfile = storedProfile ? null : await ensureCustomProfile(userRecord.uid, role);
            const permissions = storedProfile
                ? sanitizePermissions(storedProfile.permissions, role)
                : ensuredProfile.permissions;
            const permissionDetails = storedProfile
                ? sanitizePermissionDetails(storedProfile.permissionDetails || firestoreData.permissionDetails, role, permissions)
                : ensuredProfile.permissionDetails;
            const active = isUserActive(firestoreData, userRecord);

            if (!storedProfile) {
                customProfiles[userRecord.uid] = {permissions, permissionDetails};
            }

            return {
                uid: userRecord.uid,
                email: userRecord.email,
                nome: firestoreData.nome || userRecord.displayName || "Sem nome",
                role,
                lojaId,
                lojaIds,
                permissions,
                permissionDetails,
                operationalCustomerEditInherited: canManageOperationalCustomerEdit(firestoreData, [], [], storedProfile),
                ativo: active,
                status: active ? USER_STATUS_ACTIVE : USER_STATUS_INACTIVE,
                authDisabled: userRecord.disabled === true,
                inativadoEm: firestoreData.inativadoEm || null,
                inativadoPor: firestoreData.inativadoPor || null,
                motivoInativacao: privateStatusData.motivoInativacao || '',
                reativadoEm: firestoreData.reativadoEm || null,
                reativadoPor: firestoreData.reativadoPor || null,
                jornadaTrabalho: sanitizeEmployeeWorkSchedule(firestoreData.jornadaTrabalho),
                dataInicioBancoHoras: normalizePointBankStartDate(
                  firestoreData.dataInicioBancoHoras ||
                  firestoreData.inicioBancoHoras ||
                  firestoreData.jornadaTrabalho?.dataInicioBancoHoras
                ),
            };
        }));

        const filteredUsers = combinedUsers.filter((userData) => {
            const targetStores = extractStoreIds(userData);
            if (requester.role === ROLE_OWNER) {
                if (requester.allStores || !requester.stores.length) {
                    return true;
                }
                return userHasAccessToStores(requester.stores, targetStores);
            }
            if (requester.role === ROLE_MANAGER) {
                return userHasAccessToStores(requester.stores, targetStores);
            }
            return false;
        });

        return {users: filteredUsers};
    } catch (error) {
        logger.error("Erro ao listar usuários:", error);
        throw new HttpsError("internal", "Não foi possível listar os usuários.");
    }
});

const assertCanChangeUserStatus = async ({
  requester,
  requesterUid,
  targetUid,
  targetProfile,
  activating,
}) => {
  const targetRole = normalizeRole(targetProfile.role);
  const targetStores = extractStoreIds(targetProfile);
  let activeOwnerCount = 0;
  if (!activating && targetRole === ROLE_OWNER && isUserActive(targetProfile)) {
    const usersSnapshot = await db.collection('users').get();
    activeOwnerCount = countActiveOwners(
        usersSnapshot.docs.map((document) => document.data() || {}),
        normalizeRole,
    );
  }
  const violation = getUserStatusPolicyViolation({
    requesterUid,
    requesterRole: requester.role,
    requesterStores: requester.stores,
    requesterAllStores: requester.allStores,
    requesterPermissionDetails: requester.permissionDetails,
    targetUid,
    targetRole,
    targetStores,
    targetActive: isUserActive(targetProfile),
    activeOwnerCount,
    activating,
  });
  const violations = {
    'self-management': {
      code: 'permission-denied',
      message: activating ?
        'Você não pode reativar sua própria conta por esta tela.' :
        'Você não pode inativar sua própria conta por esta tela.',
    },
    'manager-permission': {
      code: 'permission-denied',
      message: 'Você não possui permissão para gerenciar o status de usuários.',
    },
    'manager-owner': {
      code: 'permission-denied',
      message: 'Gerentes não podem alterar o status de um Dono.',
    },
    'store-scope': {
      code: 'permission-denied',
      message: 'Você não pode alterar usuários fora do seu escopo de lojas.',
    },
    'last-active-owner': {
      code: 'failed-precondition',
      message: 'Não é possível inativar este usuário porque ele é o último Dono ativo da empresa.',
    },
  };
  if (violation) {
    throw new HttpsError(
        violations[violation].code,
        violations[violation].message,
    );
  }
};

const getUserStatusAuditStoreIds = async (targetProfile) => {
  const targetStores = extractStoreIds(targetProfile);
  if (targetStores.length) return targetStores;
  const storesSnapshot = await db.collection('lojas').select().get();
  return storesSnapshot.docs.map((document) => document.id);
};

const persistUserStatusAndAudit = async ({
  targetUid,
  targetProfile,
  targetAuth,
  requesterUid,
  requester,
  activating,
  reason,
  tokensRevoked,
}) => {
  const timestamp = FieldValue.serverTimestamp();
  const previousStatus = isUserActive(targetProfile) ?
    USER_STATUS_ACTIVE :
    USER_STATUS_INACTIVE;
  const nextStatus = activating ? USER_STATUS_ACTIVE : USER_STATUS_INACTIVE;
  const targetStores = extractStoreIds(targetProfile);
  const actorProfile = requester.profile || {};
  const actorEmail = actorProfile.email || '';
  const commonAudit = {
    categoria: 'usuarios',
    tipo: activating ? 'reativacao_usuario' : 'inativacao_usuario',
    action: activating ? 'Usuário reativado' : 'Usuário inativado',
    usuarioAfetado: targetProfile.nome || targetAuth.displayName || targetAuth.email || targetUid,
    usuarioAfetadoUid: targetUid,
    usuarioAfetadoEmail: targetProfile.email || targetAuth.email || '',
    perfil: normalizeRole(targetProfile.role),
    lojaIds: targetStores,
    statusAnterior: previousStatus,
    novoStatus: nextStatus,
    motivo: activating ? '' : reason,
    realizadoPorUid: requesterUid,
    realizadoPor: actorProfile.nome || actorEmail || requesterUid,
    userEmail: actorEmail,
    timestamp,
    firebaseAuthentication: {
      disabled: !activating,
      tokensRevoked,
      resultado: 'sucesso',
    },
  };
  const details = activating ?
    `${commonAudit.usuarioAfetado} (${commonAudit.usuarioAfetadoEmail}) foi reativado com o mesmo perfil, lojas e permissões.` :
    `${commonAudit.usuarioAfetado} (${commonAudit.usuarioAfetadoEmail}) foi inativado. Motivo: ${reason}. Firebase Auth desabilitado e sessões revogadas.`;
  const statusPatch = activating ? {
    ativo: true,
    status: USER_STATUS_ACTIVE,
    reativadoEm: timestamp,
    reativadoPor: requesterUid,
    updatedAt: timestamp,
    firebaseAuthDisabled: false,
  } : {
    ativo: false,
    status: USER_STATUS_INACTIVE,
    inativadoEm: timestamp,
    inativadoPor: requesterUid,
    updatedAt: timestamp,
    firebaseAuthDisabled: true,
  };
  const auditStoreIds = await getUserStatusAuditStoreIds(targetProfile);
  const batch = db.batch();
  batch.set(db.collection('users').doc(targetUid), statusPatch, {merge: true});
  if (!activating) {
    batch.set(db.collection('userStatusMetadata').doc(targetUid), {
      motivoInativacao: reason,
      inativadoEm: timestamp,
      inativadoPor: requesterUid,
      updatedAt: timestamp,
    }, {merge: true});
  }
  batch.set(db.collection('auditLogs').doc(), {
    ...commonAudit,
    details,
  });
  auditStoreIds.forEach((storeId) => {
    const logRef = db.collection('lojas').doc(storeId)
        .collection('configuracoes').doc(CONFIG_DOC_ID)
        .collection('logs').doc();
    batch.set(logRef, {
      ...commonAudit,
      details,
      lojaId: storeId,
    });
  });
  await batch.commit();
  return {
    ...statusPatch,
    ativo: activating,
    status: nextStatus,
  };
};

const changeUserStatus = async (request, activating) => {
  const requesterUid = request.auth?.uid;
  const requester = await verifyManagementAccess(requesterUid);
  const targetUid = typeof request.data?.uid === 'string' ?
    request.data.uid.trim() :
    '';
  const reason = normalizeInactivationReason(request.data?.motivo);
  if (!targetUid) {
    throw new HttpsError('invalid-argument', 'UID do usuário é obrigatório.');
  }
  if (!activating && !reason) {
    throw new HttpsError(
        'invalid-argument',
        'O motivo da inativação é obrigatório.',
    );
  }

  const targetRef = db.collection('users').doc(targetUid);
  const targetSnapshot = await targetRef.get();
  if (!targetSnapshot.exists) {
    throw new HttpsError('not-found', 'Usuário não encontrado.');
  }
  const targetProfile = targetSnapshot.data() || {};
  const targetAuth = await auth.getUser(targetUid).catch((error) => {
    if (error?.code === 'auth/user-not-found') {
      throw new HttpsError(
          'failed-precondition',
          'O usuário não existe no Firebase Authentication.',
      );
    }
    throw error;
  });
  const internalActive = isUserActive(targetProfile);
  const authActive = targetAuth.disabled !== true;
  const alreadyInDesiredState = activating ?
    internalActive && authActive :
    !internalActive && !authActive;
  if (alreadyInDesiredState) {
    return {
      success: true,
      unchanged: true,
      uid: targetUid,
      ativo: activating,
      status: activating ? USER_STATUS_ACTIVE : USER_STATUS_INACTIVE,
      message: activating ?
        'O usuário já está ativo.' :
        'O usuário já está inativo.',
    };
  }

  await assertCanChangeUserStatus({
    requester,
    requesterUid,
    targetUid,
    targetProfile,
    activating,
  });

  let tokensRevoked = false;
  if (activating) {
    await auth.updateUser(targetUid, {disabled: false});
  } else {
    await auth.updateUser(targetUid, {disabled: true});
    await auth.revokeRefreshTokens(targetUid);
    tokensRevoked = true;
  }

  const persisted = await persistUserStatusAndAudit({
    targetUid,
    targetProfile,
    targetAuth,
    requesterUid,
    requester,
    activating,
    reason,
    tokensRevoked,
  });
  return {
    success: true,
    unchanged: false,
    uid: targetUid,
    ativo: persisted.ativo,
    status: persisted.status,
    authDisabled: !activating,
    tokensRevoked,
    message: activating ?
      'Usuário reativado com sucesso.' :
      'Usuário inativado com sucesso.',
  };
};

exports.inativarUsuario = onCall(async (request) => {
  try {
    return await changeUserStatus(request, false);
  } catch (error) {
    rethrowHttpsError(error);
    logger.error('Erro ao inativar usuário:', error);
    throw new HttpsError('internal', 'Não foi possível inativar o usuário.');
  }
});

exports.reativarUsuario = onCall(async (request) => {
  try {
    return await changeUserStatus(request, true);
  } catch (error) {
    rethrowHttpsError(error);
    logger.error('Erro ao reativar usuário:', error);
    throw new HttpsError('internal', 'Não foi possível reativar o usuário.');
  }
});

// Cria um novo usuário
exports.createUser = onCall(async (request) => {
    const requester = await verifyManagementAccess(request.auth?.uid);
    const {
        email,
        senha,
        nome,
        role,
        lojaId,
        lojaIds = [],
        permissions: requestedPermissions = null,
        permissionDetails: requestedPermissionDetails = null,
        editOperationalCustomer,
        jornadaTrabalho = null,
        dataInicioBancoHoras = "",
    } = request.data;
    try {
		if (!email || !senha || !nome) {
            throw new HttpsError("invalid-argument", "Email, senha e nome são obrigatórios.");
        }

        const normalizedRole = normalizeRole(role);

        if (normalizedRole === ROLE_OWNER && requester.role !== ROLE_OWNER) {
            throw new HttpsError("permission-denied", "Somente donos podem criar outros donos.");
        }

        let targetStores = [];
        if (normalizedRole === ROLE_OWNER) {
            targetStores = Array.isArray(lojaIds) ? lojaIds : [];
            if (requester.role === ROLE_OWNER && !requester.allStores && requester.stores.length) {
                if (!userHasAccessToStores(requester.stores, targetStores)) {
                    throw new HttpsError("permission-denied", "Você não pode atribuir lojas fora do seu escopo.");
                }
            }
        } else {
            const primaryStore = lojaId || (Array.isArray(lojaIds) && lojaIds.length ? lojaIds[0] : null);
            if (!primaryStore) {
                throw new HttpsError("invalid-argument", "lojaId é obrigatório para este tipo de usuário.");
            }
            targetStores = Array.isArray(lojaIds) && lojaIds.length ? lojaIds : [primaryStore];
            const requesterStores = requester.role === ROLE_OWNER && requester.allStores ? targetStores : requester.stores;
            if (!userHasAccessToStores(requesterStores, targetStores)) {
                throw new HttpsError("permission-denied", "Você não pode criar usuários para outras lojas.");
            }
        }
        assertManagerCannotGrantOwnerAccess(requester, normalizedRole, requestedPermissions, targetStores);
        await assertManagerCannotGrantUserStatusAccess(
            requester,
            null,
            requestedPermissionDetails,
        );
        assertOperationalCustomerEditChange(requester, editOperationalCustomer, null, targetStores, normalizedRole);
        const sanitizedWorkSchedule = sanitizeEmployeeWorkSchedule(jornadaTrabalho);
        const sanitizedBankStartDate = normalizePointBankStartDate(dataInicioBancoHoras);

        const userRecord = await auth.createUser({
            email,
            password: senha,
            displayName: nome,
        });
        const {permissions, permissionDetails} = await ensureCustomProfile(
            userRecord.uid,
            normalizedRole,
            requestedPermissions,
            requestedPermissionDetails,
            editOperationalCustomer,
        );

        await db.collection("users").doc(userRecord.uid).set({
            email,
            nome,
            role: persistedStaffRole(role,normalizedRole),
            lojaId: targetStores[0] || null,
            lojaIds: targetStores,
            permissions,
            permissionDetails,
            ativo: true,
            status: USER_STATUS_ACTIVE,
            jornadaTrabalho: sanitizedWorkSchedule,
            dataInicioBancoHoras: sanitizedBankStartDate,
            createdAt: FieldValue.serverTimestamp(),
            updatedAt: FieldValue.serverTimestamp(),
        });
        return {uid: userRecord.uid, message: "Usuário criado com sucesso!"};
    } catch (error) {
        rethrowHttpsError(error);
        logger.error("Erro ao criar usuário:", error);
        throw new HttpsError("internal", `Erro ao criar usuário: ${error.message}`);
    }
});

function managementStoreScope(profile, code = 'permission-denied') {
  try {
    return directoryStoreScope(profile, {forManagement: true});
  } catch (error) {
    if (error.httpStatus === 403) throw new HttpsError(code, error.message);
    throw error;
  }
}

function operationalEditScope(profile, custom, scope) {
  const permissions = sanitizePermissions(custom.permissions || profile.permissions, profile.role);
  const canEdit = createOperationalCustomerEditPolicy(profile, custom, scope, permissions);
  return {allStores: scope.allStores && canEdit(null), stores: scope.stores.filter(canEdit)};
}

// Atualiza um usuário
exports.updateUser = onCall(async (request) => {
    const actorUid = request.auth?.uid;
    const {
        uid,
        nome,
        role,
        email,
        lojaId,
        lojaIds,
        permissions: requestedPermissions = null,
        permissionDetails: requestedPermissionDetails = null,
        editOperationalCustomer,
        jornadaTrabalho = null,
        dataInicioBancoHoras = "",
    } = request.data;

    if (!uid || !nome || !role) {
        throw new HttpsError("invalid-argument", "Dados incompletos. UID, nome e role são obrigatórios.");
    }

    assertNotManagingSelf(actorUid, uid);

    try {
        const rawRole = typeof role === 'string' ? role.toLowerCase() : '';
        if (![ROLE_OWNER, 'owner', 'admin', ROLE_MANAGER, ROLE_ATTENDANT, ROLE_ACCOUNTANT, 'accountant'].includes(rawRole)) {
            throw new HttpsError('invalid-argument', 'Papel administrativo inválido.');
        }
        const normalizedRole = rawRole === 'owner' ? ROLE_OWNER : normalizeRole(rawRole);
        const updateDisplayName = await db.runTransaction(async (tx) => {
            const requester = await verifyManagementAccess(actorUid, tx);
            const requesterScope = managementStoreScope(requester.profile);
            const existingProfile = await getUserProfile(uid, tx);
            const existingScope = managementStoreScope(existingProfile);
            const existingStores = existingScope.stores;
            const existingRole = normalizeRole(existingProfile.role);
            const nextRole = persistedStaffRole(rawRole, normalizedRole, existingProfile);
            assertOwnerAccountChange(requester, normalizedRole, existingProfile.role, HttpsError);
            if (lojaIds !== undefined && !Array.isArray(lojaIds)) {
                throw new HttpsError('invalid-argument', 'A lista de lojas deve ser uma lista válida.');
            }
            const suppliedPrimary = lojaId !== undefined && lojaId !== null && lojaId !== '';
            if (suppliedPrimary && typeof lojaId !== 'string') {
                throw new HttpsError('invalid-argument', 'Loja principal inválida.');
            }
            const proposedStores = lojaIds?.length ? lojaIds :
                suppliedPrimary ? [lojaId] : lojaIds === undefined ? existingStores : [];
            const proposedPrimary = suppliedPrimary ? lojaId : proposedStores[0] ?? null;
            if (proposedPrimary !== null && !proposedStores.includes(proposedPrimary)) {
                throw new HttpsError('invalid-argument', 'A loja principal deve constar nas lojas atribuídas.');
            }
            const proposedProfile = {
                ...existingProfile,
                role: nextRole,
                lojaId: proposedPrimary,
                lojaIds: [...new Set(proposedStores)],
            };
            if (Object.hasOwn(existingProfile, 'lojas')) proposedProfile.lojas = proposedProfile.lojaIds;
            const proposedScope = managementStoreScope(proposedProfile, 'invalid-argument');
            const targetStores = proposedScope.stores;
            if (!proposedScope.allStores && !targetStores.length) {
                throw new HttpsError('invalid-argument', 'Selecione pelo menos uma loja para este usuário.');
            }
            if (requester.role === ROLE_MANAGER && (existingRole === ROLE_OWNER || normalizedRole === ROLE_OWNER)) {
                throw new HttpsError('permission-denied', 'Gerentes não podem atualizar dados de donos.');
            }
            if (!requesterScope.allStores && (
                !existingStores.length || !targetStores.length ||
                !userHasAccessToStores(requesterScope.stores, existingStores) ||
                !userHasAccessToStores(requesterScope.stores, targetStores)
            )) {
                throw new HttpsError('permission-denied', 'Você não pode atualizar usuários de outra loja.');
            }

            const customRef = db.collection('customProfiles').doc(uid);
            const custom = (await tx.get(customRef)).data() || {};
            assertManagerCannotGrantOwnerAccess(requester, normalizedRole, requestedPermissions, targetStores);
            await assertManagerCannotGrantUserStatusAccess(requester, uid, requestedPermissionDetails, tx);
            assertOperationalCustomerEditChange(requester, editOperationalCustomer, existingStores, targetStores, normalizedRole);
            if (requestedPermissions !== null && (
                typeof requestedPermissions !== 'object' || Array.isArray(requestedPermissions)
            )) {
                throw new HttpsError('invalid-argument', 'Permissões inválidas.');
            }
            if (Object.hasOwn(requestedPermissions || {}, 'clientes') &&
                typeof requestedPermissions.clientes !== 'boolean') {
                throw new HttpsError('invalid-argument', 'A permissão Clientes deve ser verdadeira ou falsa.');
            }
            const existingPermissions = sanitizePermissions(custom.permissions || existingProfile.permissions, existingRole);
            const permissionsToSave = {...(requestedPermissions || existingPermissions)};
            const configured = custom.permissions || existingProfile.permissions;
            if (!Object.hasOwn(requestedPermissions || {}, 'clientes') &&
                Object.hasOwn(configured || {}, 'clientes')) {
                permissionsToSave.clientes = configured.clientes === true;
            }
            const nextPermissions = sanitizePermissions(permissionsToSave, normalizedRole);
            const oldGrant = custom.permissionDetails?.clientes?.edit_operational_customer;
            const newGrant = editOperationalCustomer === undefined ? oldGrant : editOperationalCustomer;
            const nextCustom = {...custom, permissions: nextPermissions,
                permissionDetails: {clientes: {edit_operational_customer: newGrant}}};
            const beforeEdit = operationalEditScope(existingProfile, custom, existingScope);
            const afterEdit = operationalEditScope(proposedProfile, nextCustom, proposedScope);
            const addsStores = !existingScope.allStores &&
                (proposedScope.allStores || targetStores.some(store => !existingStores.includes(store)));
            const expandsEdit = !beforeEdit.allStores &&
                (afterEdit.allStores || afterEdit.stores.some(store => !beforeEdit.stores.includes(store)));
            // A disabled Clientes module must not allow an existing grant to move to a new store.
            if (editOperationalCustomer === undefined && (expandsEdit || (oldGrant === true && addsStores))) {
                assertOperationalCustomerEditChange(requester, true, existingStores, targetStores, normalizedRole);
            }

            const currentUser = await auth.getUser(uid);
            // Older CRM versions echo the login email. It is only an assertion.
            if (Object.hasOwn(request.data, 'email') &&
                (typeof email !== 'string' || email !== currentUser.email)) {
                throw new HttpsError('invalid-argument', 'O e-mail de login não pode ser alterado neste formulário.');
            }
            const sanitizedWorkSchedule = sanitizeEmployeeWorkSchedule(jornadaTrabalho || existingProfile.jornadaTrabalho);
            const bankStartDate = Object.hasOwn(request.data, 'dataInicioBancoHoras')
                ? dataInicioBancoHoras : existingProfile.dataInicioBancoHoras;
            const {permissions, permissionDetails} = await ensureCustomProfile(
                uid, normalizedRole, permissionsToSave, requestedPermissionDetails, editOperationalCustomer, tx,
            );
            tx.set(db.collection('users').doc(uid), {
                nome, role: nextRole, lojaId: proposedPrimary, lojaIds: targetStores,
                ...(Object.hasOwn(existingProfile, 'lojas') ? {lojas: targetStores} : {}),
                permissions, permissionDetails, jornadaTrabalho: sanitizedWorkSchedule,
                dataInicioBancoHoras: normalizePointBankStartDate(bankStartDate),
            }, {merge: true});
            if (addsStores || existingScope.allStores !== proposedScope.allStores ||
                existingStores.some(store => !targetStores.includes(store)) ||
                oldGrant !== newGrant || beforeEdit.allStores !== afterEdit.allStores ||
                beforeEdit.stores.length !== afterEdit.stores.length || expandsEdit) {
                tx.create(db.collection('integrations/customerStoreRelationships/permissionAudit').doc(), {
                    actorUid, targetUid: uid, timestamp: FieldValue.serverTimestamp(),
                    before: {storeIds: existingStores, ...beforeEdit, grant: typeof oldGrant === 'boolean' ? oldGrant : null},
                    after: {storeIds: targetStores, ...afterEdit, grant: typeof newGrant === 'boolean' ? newGrant : null},
                });
            }
            return currentUser.displayName !== nome;
        });
        if (updateDisplayName) {
            try {
                await auth.updateUser(uid, {displayName: nome});
            } catch (error) {
                logger.error('Falha ao sincronizar nome de exibição após salvar usuário', {uid, code: error.code});
                throw new HttpsError('unavailable',
                    'Cadastro salvo. O nome de exibição do login não foi sincronizado. Reabra o cadastro e salve novamente para tentar a sincronização.',
                    {firestoreSaved: true, displayNameSynced: false});
            }
        }
        return { message: "Usuário atualizado com sucesso!" };
    } catch (error) {
        rethrowHttpsError(error);
        logger.error("Erro detalhado ao atualizar usuário:", {
            code: error.code,
            message: error.message,
            uid: uid,
        });
        
        const detailedMessage = `Não foi possível atualizar o usuário. Motivo: ${error.message || 'Erro interno no servidor.'}`;

        throw new HttpsError("internal", detailedMessage, { originalCode: error.code });
    }
});

// Deleta um usuário
exports.deleteUser = onCall(async (request) => {
    const requester = await verifyManagementAccess(request.auth?.uid);
    const {uid} = request.data;
    assertNotManagingSelf(request.auth?.uid, uid);

    try {
		const targetProfile = await getUserProfile(uid);
        const targetStores = extractStoreIds(targetProfile);
        const targetRole = normalizeRole(targetProfile.role);
        assertOwnerAccountChange(requester,null,targetProfile.role,HttpsError);

        if (targetRole === ROLE_OWNER && requester.role !== ROLE_OWNER) {
            throw new HttpsError("permission-denied", "Somente donos podem remover outros donos.");
        }

        const requesterStores = requester.role === ROLE_OWNER && requester.allStores ? targetStores : requester.stores;
        if (requester.role === ROLE_MANAGER && !userHasAccessToStores(requesterStores, targetStores)) {
            throw new HttpsError("permission-denied", "Você não pode remover usuários de outra loja.");
        }

        await auth.deleteUser(uid);
        await db.collection("users").doc(uid).delete();
        await db.collection('customProfiles').doc(uid).delete();
        return {message: "Usuário deletado com sucesso!"};
    } catch (error) {
        rethrowHttpsError(error);
        logger.error("Erro ao deletar usuário:", error);
        throw new HttpsError("internal", "Não foi possível deletar o usuário.");
    }
});

// Atualiza a senha de um usuário
exports.updateUserPassword = onCall(async (request) => {
    const requester = await verifyManagementAccess(request.auth?.uid);
    const {uid, newPassword} = request.data;
    assertNotManagingSelf(request.auth?.uid, uid);

    try {
		const targetProfile = await getUserProfile(uid);
        const targetRole = normalizeRole(targetProfile.role);
        if (targetRole === ROLE_OWNER && requester.role !== ROLE_OWNER) {
            throw new HttpsError("permission-denied", "Somente donos podem alterar a senha de outro dono.");
        }
        if (requester.role === ROLE_MANAGER) {
            const targetStores = extractStoreIds(targetProfile);
            if (!userHasAccessToStores(requester.stores, targetStores)) {
                throw new HttpsError("permission-denied", "Você não pode alterar usuários de outra loja.");
            }
        }
        assertOwnerAccountChange(requester,null,targetProfile.role,HttpsError);
        await auth.updateUser(uid, {password: newPassword});
        return {message: "Senha alterada com sucesso!"};
    } catch (error) {
        rethrowHttpsError(error);
        logger.error("Erro ao alterar senha:", error);
        throw new HttpsError("internal", "Não foi possível alterar a senha.");
    }
});

const FINANCIAL_RECURRENCE_FIXED = 'fixa';
const FINANCIAL_RECURRENCE_VARIABLE = 'variavel';
const FINANCIAL_RECURRENCE_SINGLE = 'avulsa';

const getFinancialMonthKey = (date = new Date()) => {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: DEFAULT_STORE_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
    }).formatToParts(date);
    const year = parts.find((part) => part.type === 'year')?.value;
    const month = parts.find((part) => part.type === 'month')?.value;
    return `${year}-${month}`;
};

const isValidFinancialMonth = (monthKey) => /^\d{4}-(0[1-9]|1[0-2])$/.test(String(monthKey || ''));

const shiftFinancialMonth = (monthKey, delta) => {
    const [year, month] = monthKey.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1 + delta, 1));
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
};

const getExpenseRecurrenceType = (expense = {}) => {
    const configuredType = String(expense.tipoRecorrencia || expense.recorrenciaTipo || '').toLowerCase();
    if ([FINANCIAL_RECURRENCE_FIXED, FINANCIAL_RECURRENCE_VARIABLE, FINANCIAL_RECURRENCE_SINGLE].includes(configuredType)) {
        return configuredType;
    }

    const normalizedCategory = String(expense.categoria || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
    if (normalizedCategory === 'despesa fixa') return FINANCIAL_RECURRENCE_FIXED;
    if (normalizedCategory === 'despesa variavel') return FINANCIAL_RECURRENCE_VARIABLE;
    return FINANCIAL_RECURRENCE_SINGLE;
};

const getExpenseMonth = (expense = {}) => {
    if (isValidFinancialMonth(expense.competencia)) return expense.competencia;
    const dueDate = expense.dataVencimento;
    if (typeof dueDate === 'string' && isValidFinancialMonth(dueDate.slice(0, 7))) {
        return dueDate.slice(0, 7);
    }
    if (dueDate && typeof dueDate.toDate === 'function') {
        return getFinancialMonthKey(dueDate.toDate());
    }
    return '';
};

const rollFinancialDueDate = (dueDate, targetMonth) => {
    const originalDate = typeof dueDate === 'string' ? dueDate.match(/^\d{4}-\d{2}-(\d{2})/) : null;
    const requestedDay = originalDate ? Number(originalDate[1]) : 1;
    const [year, month] = targetMonth.split('-').map(Number);
    const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    return `${targetMonth}-${String(Math.min(requestedDay, maxDay)).padStart(2, '0')}`;
};

const prepareRecurringExpensesForStores = async (storeIds, sourceMonth) => {
    const targetMonth = shiftFinancialMonth(sourceMonth, 1);
    let createdCount = 0;
    let ignoredCount = 0;
    let batch = db.batch();
    let batchSize = 0;

    const commitBatch = async () => {
        if (!batchSize) return;
        await batch.commit();
        batch = db.batch();
        batchSize = 0;
    };

    for (const storeId of storeIds) {
        const expensesCollection = db.collection('lojas').doc(storeId).collection('contas_a_pagar');
        const snapshot = await expensesCollection.get();

        for (const expenseDoc of snapshot.docs) {
            const expense = expenseDoc.data() || {};
            const recurrenceType = getExpenseRecurrenceType(expense);

            if (recurrenceType === FINANCIAL_RECURRENCE_SINGLE || getExpenseMonth(expense) !== sourceMonth) {
                continue;
            }

            const seriesId = String(expense.serieRecorrenciaId || expenseDoc.id);
            const targetId = `${seriesId}__${targetMonth}`;
            const targetRef = expensesCollection.doc(targetId);
            const existingTarget = await targetRef.get();
            if (existingTarget.exists) {
                ignoredCount += 1;
                continue;
            }

            const targetExpense = {
                ...expense,
                valor: recurrenceType === FINANCIAL_RECURRENCE_VARIABLE ? 0 : Number(expense.valor || 0),
                dataVencimento: rollFinancialDueDate(expense.dataVencimento, targetMonth),
                competencia: targetMonth,
                status: 'Pendente',
                tipoRecorrencia: recurrenceType,
                recorrente: true,
                aguardandoFatura: recurrenceType === FINANCIAL_RECURRENCE_VARIABLE,
                serieRecorrenciaId: seriesId,
                geradoPorRecorrencia: true,
                recorrenciaOrigemId: expenseDoc.id,
                recorrenciaOrigemCompetencia: sourceMonth,
                createdAt: FieldValue.serverTimestamp(),
                updatedAt: FieldValue.serverTimestamp(),
            };

            delete targetExpense.dataPagamento;
            delete targetExpense.pagoEm;
            delete targetExpense.baixadoEm;

            batch.set(targetRef, targetExpense);
            batchSize += 1;
            createdCount += 1;

            if (batchSize >= 400) {
                await commitBatch();
            }
        }
    }

    await commitBatch();
    return {sourceMonth, targetMonth, createdCount, ignoredCount};
};

exports.prepareNextFinancialMonth = onCall(async (request) => {
    const requester = await verifyManagementAccess(request.auth?.uid);
    const requestedStores = Array.isArray(request.data?.storeIds)
        ? Array.from(new Set(request.data.storeIds.filter((storeId) => typeof storeId === 'string' && storeId)))
        : [];
    const sourceMonth = isValidFinancialMonth(request.data?.sourceMonth)
        ? request.data.sourceMonth
        : getFinancialMonthKey();

    let allowedStores = requester.stores;
    if (requester.role === ROLE_OWNER && requester.allStores) {
        if (requestedStores.length) {
            allowedStores = requestedStores;
        } else {
            const storesSnapshot = await db.collection('lojas').get();
            allowedStores = storesSnapshot.docs.map((storeDoc) => storeDoc.id);
        }
    } else if (requestedStores.length) {
        if (!userHasAccessToStores(requester.stores, requestedStores)) {
            throw new HttpsError('permission-denied', 'Você não pode preparar contas de outra loja.');
        }
        allowedStores = requestedStores;
    }

    if (!allowedStores.length) {
        throw new HttpsError('failed-precondition', 'Nenhuma loja disponível para preparar o mês seguinte.');
    }

    return prepareRecurringExpensesForStores(allowedStores, sourceMonth);
});

exports.rollFinancialRecurringExpenses = onSchedule({
    schedule: '15 3 * * *',
    timeZone: DEFAULT_STORE_TIMEZONE,
    region: 'southamerica-east1',
}, async () => {
    const sourceMonth = getFinancialMonthKey();
    const storesSnapshot = await db.collection('lojas').get();
    const storeIds = storesSnapshot.docs.map((storeDoc) => storeDoc.id);
    const result = await prepareRecurringExpensesForStores(storeIds, sourceMonth);
    logger.info('Virada automatica do financeiro concluida.', result);
});

const getTransferFinancialMonth = (transfer = {}) => {
    const paymentDate = transfer.dataPagamento || transfer.dataPagamentoConfirmado;
    if (typeof paymentDate === 'string' && /^\d{4}-\d{2}/.test(paymentDate)) {
        return paymentDate.slice(0, 7);
    }
    if (paymentDate && typeof paymentDate.toDate === 'function') {
        return getFinancialMonthKey(paymentDate.toDate());
    }
    return getFinancialMonthKey();
};

const getFinancialDateComparableValue = (value) => {
    if (value && typeof value.toMillis === 'function') {
        return value.toMillis();
    }
    return value || null;
};

const transferFinancialDataChanged = (before = {}, after = {}) => (
    before.status !== after.status
    || before.totalRepasse !== after.totalRepasse
    || before.lojaOrigemId !== after.lojaOrigemId
    || before.lojaOrigemNome !== after.lojaOrigemNome
    || before.lojaDestinoId !== after.lojaDestinoId
    || before.lojaDestinoNome !== after.lojaDestinoNome
    || before.dataPagamento !== after.dataPagamento
    || getFinancialDateComparableValue(before.dataPagamentoConfirmado)
        !== getFinancialDateComparableValue(after.dataPagamentoConfirmado)
);

const TRANSFER_FINANCIAL_MODEL = 'origem_entrada_destino_despesa_v2';

const syncConfirmedTransferFinancialRecords = async ({
    transferId,
    transferRef,
    transfer,
    previousTransfer = {},
    syncSource = 'trigger',
}) => {
    const destinationStoreId = String(transfer.lojaDestinoId || '').trim();
    const originStoreId = String(transfer.lojaOrigemId || '').trim();
    const originName = String(
        transfer.lojaOrigemNome || originStoreId || 'Loja de origem'
    ).trim();
    const destinationName = String(
        transfer.lojaDestinoNome || destinationStoreId || 'Loja de destino'
    ).trim();
    const amount = Number(transfer.totalRepasse);

    if (!originStoreId || !destinationStoreId || !transferId || !Number.isFinite(amount) || amount < 0) {
        logger.warn('Repasse confirmado sem dados válidos para gerar lançamentos financeiros.', {
            transferId,
            originStoreId,
            destinationStoreId,
            amount,
        });
        return false;
    }

    const entryId = `repasse_entre_lojas_${transferId}`;
    const expenseId = `repasse_entre_lojas_${transferId}`;
    const previousOriginStoreId = String(previousTransfer.lojaOrigemId || '').trim();
    const previousDestinationStoreId = String(previousTransfer.lojaDestinoId || '').trim();
    const entryRef = db.collection('lojas')
        .doc(originStoreId)
        .collection('contas_a_receber')
        .doc(entryId);
    const expenseRef = db.collection('lojas')
        .doc(destinationStoreId)
        .collection('contas_a_pagar')
        .doc(expenseId);
    const previousEntryRef = (
        previousTransfer.status === 'pagamento_confirmado'
        && previousOriginStoreId
        && previousOriginStoreId !== originStoreId
    )
        ? db.collection('lojas')
            .doc(previousOriginStoreId)
            .collection('contas_a_receber')
            .doc(entryId)
        : null;
    const previousExpenseRef = (
        previousTransfer.status === 'pagamento_confirmado'
        && previousDestinationStoreId
        && previousDestinationStoreId !== destinationStoreId
    )
        ? db.collection('lojas')
            .doc(previousDestinationStoreId)
            .collection('contas_a_pagar')
            .doc(expenseId)
        : null;
    const legacyEntryRef = db.collection('lojas')
        .doc(destinationStoreId)
        .collection('contas_a_receber')
        .doc(entryId);
    const legacyExpenseRef = db.collection('lojas')
        .doc(originStoreId)
        .collection('contas_a_pagar')
        .doc(expenseId);
    const previousLegacyEntryRef = previousTransfer.status === 'pagamento_confirmado' && previousDestinationStoreId
        ? db.collection('lojas')
            .doc(previousDestinationStoreId)
            .collection('contas_a_receber')
            .doc(entryId)
        : null;
    const previousLegacyExpenseRef = previousTransfer.status === 'pagamento_confirmado' && previousOriginStoreId
        ? db.collection('lojas')
            .doc(previousOriginStoreId)
            .collection('contas_a_pagar')
            .doc(expenseId)
        : null;
    const operationDate = (
        transfer.dataPagamento
        || transfer.dataPagamentoConfirmado
        || admin.firestore.Timestamp.now()
    );
    const competence = getTransferFinancialMonth(transfer);
    const now = FieldValue.serverTimestamp();
    const isNewEntry = (
        previousTransfer.status !== 'pagamento_confirmado'
        || previousOriginStoreId !== originStoreId
        || transfer.financeiroModelo !== TRANSFER_FINANCIAL_MODEL
        || !previousTransfer.financeiroContaReceberId
    );
    const isNewExpense = (
        previousTransfer.status !== 'pagamento_confirmado'
        || previousDestinationStoreId !== destinationStoreId
        || transfer.financeiroModelo !== TRANSFER_FINANCIAL_MODEL
        || !previousTransfer.financeiroContaPagarId
    );
    const entryData = {
        tipo: 'entrada',
        descricao: `Repasse automático - ${destinationName}`,
        valor: amount,
        dataRecebimento: operationDate,
        competencia: competence,
        categoria: 'Repasse Interno',
        fonte: 'Entre Lojas',
        canal: 'Entre Lojas',
        metodo: 'Repasse Interno',
        status: 'Recebido',
        centroCusto: originStoreId,
        lojaId: originStoreId,
        origemAutomatica: 'entre_lojas',
        transferenciaEntreLojasId: transferId,
        transferenciaEntreLojasRef: transferRef,
        lojaOrigemId: originStoreId,
        lojaOrigemNome: originName,
        lojaDestinoId: destinationStoreId,
        lojaDestinoNome: destinationName,
        updatedAt: now,
        ...(isNewEntry ? {createdAt: now} : {}),
    };
    const expenseData = {
        tipo: 'saida',
        descricao: `Compra/Repasse interno para - ${originName}`,
        valor: amount,
        dataVencimento: operationDate,
        dataPagamento: operationDate,
        competencia: competence,
        categoria: 'Repasse Entre Lojas',
        fonte: 'Transferência Interna',
        canal: 'Entre Lojas',
        status: 'Pago',
        centroCusto: destinationStoreId,
        lojaId: destinationStoreId,
        origemAutomatica: 'entre_lojas',
        transferenciaEntreLojasId: transferId,
        transferenciaEntreLojasRef: transferRef,
        lojaOrigemId: originStoreId,
        lojaOrigemNome: originName,
        lojaDestinoId: destinationStoreId,
        lojaDestinoNome: destinationName,
        updatedAt: now,
        ...(isNewExpense ? {createdAt: now} : {}),
    };

    const batch = db.batch();
    const currentPaths = new Set([entryRef.path, expenseRef.path]);
    const obsoleteRefs = new Map();
    [previousEntryRef, previousExpenseRef, legacyEntryRef, legacyExpenseRef, previousLegacyEntryRef, previousLegacyExpenseRef]
        .filter((ref) => ref && !currentPaths.has(ref.path))
        .forEach((ref) => obsoleteRefs.set(ref.path, ref));
    obsoleteRefs.forEach((ref) => batch.delete(ref));
    batch.set(entryRef, entryData, {merge: true});
    batch.set(expenseRef, expenseData, {merge: true});
    batch.set(transferRef, {
        financeiroIntegrado: true,
        financeiroModelo: TRANSFER_FINANCIAL_MODEL,
        financeiroContaReceberId: entryId,
        financeiroContaPagarId: expenseId,
        financeiroContaReceberLojaId: originStoreId,
        financeiroContaPagarLojaId: destinationStoreId,
        financeiroIntegradoEm: now,
    }, {merge: true});
    await batch.commit();

    logger.info('Entrada e saída financeiras sincronizadas a partir de repasse confirmado.', {
        syncSource,
        transferId,
        originStoreId,
        destinationStoreId,
        entryId,
        expenseId,
        amount,
    });
    return true;
};

exports.syncConfirmedTransferToFinancialEntry = onDocumentUpdated({
    document: 'transferenciasEntreLojas/{transferId}',
    region: 'southamerica-east1',
}, async (event) => {
    const previousTransfer = event.data?.before.data() || {};
    const transfer = event.data?.after.data() || {};

    if (
        transfer.status !== 'pagamento_confirmado'
        || !transferFinancialDataChanged(previousTransfer, transfer)
    ) {
        return;
    }

    await syncConfirmedTransferFinancialRecords({
        transferId: String(event.params.transferId || ''),
        transferRef: event.data.after.ref,
        transfer,
        previousTransfer,
    });
});

exports.reconcileConfirmedTransferFinancialRecords = onSchedule({
    schedule: 'every 15 minutes',
    timeZone: DEFAULT_STORE_TIMEZONE,
    region: 'southamerica-east1',
}, async () => {
    const transfersSnapshot = await db.collection('transferenciasEntreLojas')
        .where('status', '==', 'pagamento_confirmado')
        .get();
    let synchronizedCount = 0;

    for (const transferDoc of transfersSnapshot.docs) {
        const transfer = transferDoc.data();
        const originStoreId = String(transfer.lojaOrigemId || '').trim();
        const destinationStoreId = String(transfer.lojaDestinoId || '').trim();
        const isCurrentModel = (
            transfer.financeiroModelo === TRANSFER_FINANCIAL_MODEL
            && transfer.financeiroContaReceberLojaId === originStoreId
            && transfer.financeiroContaPagarLojaId === destinationStoreId
        );

        if (isCurrentModel) {
            continue;
        }

        const synchronized = await syncConfirmedTransferFinancialRecords({
            transferId: transferDoc.id,
            transferRef: transferDoc.ref,
            transfer,
            previousTransfer: transfer,
            syncSource: 'scheduled-reconciliation',
        });
        if (synchronized) {
            synchronizedCount += 1;
        }
    }

    logger.info('Reconciliação de repasses financeiros concluída.', {
        confirmedTransferCount: transfersSnapshot.size,
        synchronizedCount,
        financialModel: TRANSFER_FINANCIAL_MODEL,
    });
});


exports.notifyNewOrder = onDocumentWritten({
    document: "lojas/{lojaId}/pedidos/{pedidoId}",
    region: "southamerica-east1",
}, async (event) => {
    let orderData = event.data?.after?.data();
    const previousOrder = event.data?.before?.data();
    if (orderData?.paymentId && orderData.payment_status === 'PAID') {
      await checkoutPayments.syncOrderStatus(event.data.after.ref.path);
      orderData = (await event.data.after.ref.get()).data();
    }
    if (!shouldNotifyOrder(previousOrder, orderData)) return;

    if (!orderData) {
        logger.warn(
            "Novo pedido criado sem dados. Notificação não enviada.",
        );
        return;
    }

    let notificationAttemptRef;
    let paidDeliveryNeedsReview = false;
    try {
        const orderId = String(
            event.params?.pedidoId || "",
        );

        const lojaId = String(
            event.params?.lojaId ||
            orderData.lojaId ||
            "",
        );

        const status = orderData.status ?
            String(orderData.status) :
            "Pendente";

        const customerName =
            orderData.clienteNome ||
            orderData.nomeCliente ||
            orderData.nome ||
            orderData.cliente?.nome ||
            "";

        const orderCode =
            orderData.numeroPedido ||
            orderData.codigo ||
            orderData.numero ||
            "";

        const title =
            "Novo pedido recebido";

        let body = customerName ?
            `Pedido de ${customerName}` :
            "Um novo pedido foi recebido.";

        if (orderCode) {
            body =
                `${body} (#${orderCode})`;
        }

        /*
         * Busca os dispositivos cadastrados.
         */
        const tokensSnapshot =
            await db
                .collection("notificationTokens")
                .get();

        if (tokensSnapshot.empty) {
            logger.info(
                "Nenhum token de notificação cadastrado.",
            );
            return;
        }

        /*
         * Mantemos token + informações do dispositivo
         * para conseguirmos separar Android nativo,
         * web e dispositivos antigos.
         */
        const tokenEntries =
            tokensSnapshot.docs.map((doc) => ({
                token: doc.id,
                data: doc.data() || {},
            }));

        /*
         * Filtra os tokens que possuem acesso
         * à loja deste pedido.
         *
         * Tokens antigos que não possuem informação
         * de loja continuam sendo aceitos para não
         * quebrar o CRM/web existente.
         */
        const allowsStoreEntry = (entry) => {
                const tokenData =
                    entry.data || {};

                const directStoreId =
                    String(
                        tokenData.storeId ||
                        tokenData.lojaId ||
                        "",
                    ).trim();

                const rawStoreIds =
                    tokenData.storeIds ||
                    tokenData.lojaIds ||
                    [];

                const storeIds =
                    Array.isArray(rawStoreIds) ?
                        rawStoreIds
                            .map((value) =>
                                String(value || "").trim(),
                            )
                            .filter(Boolean) :
                        [];

                const allStores =
                    tokenData.allStores === true;

                const hasStoreScope =
                    allStores ||
                    directStoreId.length > 0 ||
                    storeIds.length > 0;

                /*
                 * Token legado.
                 * Mantém o comportamento atual.
                 */
                if (!hasStoreScope) {
                    return true;
                }

                return (
                    allStores ||
                    directStoreId === lojaId ||
                    storeIds.includes(lojaId)
                );
            };
        const storeTokenEntries = tokenEntries.filter(allowsStoreEntry);

        const paidOnline = Boolean(orderData.paymentId);
        const nativeAliases = new Set(paidOnline ? tokensSnapshot.docs.map(nativeToken).filter(Boolean) : []);
        let paidAndroid = [];
        let orderRevisionRef;
        let paidRuntime;
        let terminalPendingCount;
        if (paidOnline) {
          try {
            paidAndroid = await loadPaidAndroidRecipients({db, tokenDocs: tokensSnapshot.docs, storeId: lojaId});
            if (paidAndroid.length) {
                const storeRef = db.collection('lojas').doc(lojaId);
                const [store, info, config] = await Promise.all([
                    storeRef.get(),
                    storeRef.collection('info').doc('dados').get(),
                    storeRef.collection('configuracoes').doc('config').get(),
                ]);
                const configData = config.data() || {};
                if (!store.exists) throw new Error('Loja do alerta pago não encontrada.');
                const scheduled = Object.values(configData.schedule || {}).some(day => day?.enabled === true);
                const forced = ['force_open','force_closed'].includes(configData.manualOverride?.mode);
                paidRuntime = {
                    storeOpen: !scheduled && !forced ? true : getStoreAvailability(configData) === 'OPEN',
                    storeName: store.data().nome || store.data().nomeFantasia ||
                        info.data()?.nome || info.data()?.nomeFantasia || lojaId,
                };
                orderRevisionRef = storeRef.collection('configuracoesInternas').doc('orderTerminal');
                terminalPendingCount = storeRef.collection('pedidos').where('status', '==', 'Pendente').count();
            }
          } catch (error) {
            paidAndroid = [];
            orderRevisionRef = terminalPendingCount = undefined;
            paidDeliveryNeedsReview = true;
            logger.warn('Falha ao preparar destinatários Android do pedido pago.', {code:error.code || 'UNKNOWN'});
          }
        }

        const paidWebEntries = paidOnline ? storeTokenEntries.filter(entry =>
            entry.data.registrationSource !== 'android_order_terminal' && !nativeAliases.has(entry.token) &&
            String(entry.data?.platform || '').toLowerCase() !== 'android') : [];
        if ((paidOnline ? paidWebEntries.length + paidAndroid.length : storeTokenEntries.length) === 0) {
            logger.info(
                `Nenhum dispositivo cadastrado para a loja ${lojaId}.`,
            );
            return;
        }

        let terminalUnderClaim;
        if (paidOnline) {
            const claimArgs = {db, admin, orderRef: event.data.after.ref, paymentId: orderData.paymentId};
            let claimed;
            try {
                claimed = await claimOnlineOrderNotification({...claimArgs, orderRevisionRef, terminalPendingCount});
            } catch (error) {
                if (!orderRevisionRef || !paidWebEntries.length) throw error;
                // The same claim key refuses a second delivery if the first transaction committed.
                paidAndroid = [];
                paidDeliveryNeedsReview = true;
                logger.warn('Contagem do terminal indisponível; somente canal web será avaliado.', {code:error.code || 'UNKNOWN'});
                claimed = await claimOnlineOrderNotification(claimArgs);
            }
            if (!claimed) return;
            terminalUnderClaim = claimed === true ? undefined : claimed;
            notificationAttemptRef = db.collection('checkoutNotificationAttempts').doc(orderData.paymentId);
        }

        /*
         * O novo aplicativo Android grava:
         *
         * platform: "android"
         *
         * Esses aparelhos receberão DATA-ONLY
         * para que o FirebaseMessagingService
         * execute mesmo com o app em segundo plano.
         */
        const androidTokens = paidOnline ? [] :
            storeTokenEntries
                .filter((entry) =>
                    String(
                        entry.data?.platform || "",
                    ).toLowerCase() === "android",
                )
                .map((entry) => entry.token);

        /*
         * Tokens web e tokens antigos continuam
         * usando o formato já existente.
         */
        let legacyTokens =
            (paidOnline ? paidWebEntries : storeTokenEntries)
                .filter((entry) =>
                    String(
                        entry.data?.platform || "",
                    ).toLowerCase() !== "android",
                )
                .map((entry) => entry.token);

        const dataPayload = {
            title,
            body,
            orderId,
            lojaId,
            status,
            url: "/",
            source: "new-order",
            playAlarm: "true",
        };

        const tokensToDelete =
            new Set();

        const collectInvalidTokens = (
            response,
            sentTokens,
        ) => {
            response.responses.forEach(
                (result, index) => {
                    if (result.success) {
                        return;
                    }

                    const errorCode =
                        result.error?.code;

                    logger.error(
                        "Falha ao enviar notificação push:",
                        result.error,
                    );

                    if (
                        errorCode ===
                            "messaging/registration-token-not-registered" ||
                        errorCode ===
                            "messaging/invalid-registration-token"
                    ) {
                        tokensToDelete.add(
                            sentTokens[index],
                        );
                    }
                },
            );
        };

        /*
         * NOVO ANDROID NATIVO
         *
         * Não usamos "notification" aqui.
         *
         * Dessa forma o payload chega no
         * NewOrderMessagingService.onMessageReceived(),
         * que cria a notificação usando o canal
         * sonoro "new_orders".
         */
        if (paidAndroid.length) {
          try {
            const currentTokens = (await db.collection('notificationTokens').get()).docs;
            const latestRecipients = await loadPaidAndroidRecipients({db, tokenDocs: currentTokens, storeId: lojaId});
            const originallyAuthorized = paidAndroid.length;
            paidAndroid = latestRecipients.filter(current => paidAndroid.some(previous =>
                previous.token === current.token && previous.uid === current.uid &&
                previous.sessionId === current.sessionId && previous.contextRevision === current.contextRevision));
            if (paidAndroid.length !== originallyAuthorized) paidDeliveryNeedsReview = true;
            // The checkout claim prevents automatic replay of any ambiguous FCM delivery.
            for (let offset = 0; offset < paidAndroid.length; offset += 100) {
                const messages = paidAndroid.slice(offset, offset + 100).map(recipient =>
                    buildPaidAndroidMessage({recipient, eventId: orderData.paymentId, order: orderData,
                        orderId, storeId: lojaId, ...terminalUnderClaim, ...paidRuntime}));
                const delivery = await admin.messaging().sendEach(messages);
                if (delivery.failureCount || delivery.responses.length !== messages.length) {
                    paidDeliveryNeedsReview = true;
                }
            }
          } catch (error) {
            paidDeliveryNeedsReview = true;
            logger.warn('Entrega Android do alerta pago requer revisão.', {code:error.code || 'UNKNOWN'});
          }
        }
        if (androidTokens.length > 0) {
            const androidMessage = {
                tokens: androidTokens,

                data: dataPayload,

                android: {
                    priority: "high",
                },
            };

            const androidResponse =
                await admin
                    .messaging()
                    .sendEachForMulticast(
                        androidMessage,
                    );

            collectInvalidTokens(
                androidResponse,
                androidTokens,
            );

            logger.info(
                `Push Android enviado. Sucesso: ` +
                `${androidResponse.successCount}. Falhas: ` +
                `${androidResponse.failureCount}.`,
            );
        }

        /*
         * CRM WEB / DISPOSITIVOS LEGADOS
         *
         * Mantém o formato que já estava
         * sendo utilizado no sistema atual.
         */
        if (paidOnline && legacyTokens.length) {
          try {
            const fresh = (await db.collection('notificationTokens').get()).docs;
            const nativeAliasesNow = new Set(fresh.map(nativeToken).filter(Boolean));
            const webNow = new Map(fresh.map(snapshot => [snapshot.id, snapshot.data() || {}]));
            const wanted = new Map(paidWebEntries.map(entry => [entry.token, entry.data]));
            legacyTokens = [...new Set(legacyTokens)].filter(token => {
              const data = webNow.get(token);
              const before = wanted.get(token);
              return data && before && data.uid === before.uid && !nativeAliasesNow.has(token) &&
                  data.registrationSource !== 'android_order_terminal' &&
                  String(data.platform || '').toLowerCase() !== 'android' && allowsStoreEntry({token,data});
            });
            if (legacyTokens.length !== wanted.size) paidDeliveryNeedsReview = true;
          } catch (error) {
            legacyTokens = [];
            paidDeliveryNeedsReview = true;
            logger.warn('Revalidação de destinatários web do alerta pago falhou.', {code:error.code || 'UNKNOWN'});
          }
        }
        if (legacyTokens.length > 0) {
            const legacyMessage = {
                tokens: legacyTokens,

                notification: {
                    title,
                    body,
                },

                data: dataPayload,

                android: {
                    priority: "high",

                    notification: {
                        title,
                        body,
                        channelId: "new-orders",
                        sound: "default",
                        clickAction:
                            "FLUTTER_NOTIFICATION_CLICK",
                    },
                },

                apns: {
                    payload: {
                        aps: {
                            alert: {
                                title,
                                body,
                            },

                            sound: "default",

                            category:
                                "NEW_ORDER",
                        },
                    },
                },

                webpush: {
                    headers: {
                        Urgency: "high",
                    },

                    notification: {
                        title,
                        body,

                        icon:
                            "/logo192.png",

                        badge:
                            "/logo192.png",

                        tag:
                            "new-order",

                        renotify:
                            true,

                        vibrate: [
                            200,
                            100,
                            200,
                        ],

                        data: {
                            orderId,
                            lojaId,
                            url: "/",
                        },
                    },

                    fcmOptions: {
                        link: "/",
                    },
                },
            };

            const legacyResponse =
                await admin
                    .messaging()
                    .sendEachForMulticast(
                        legacyMessage,
                    );

            collectInvalidTokens(
                legacyResponse,
                legacyTokens,
            );
            if (paidOnline && (legacyResponse.failureCount || legacyResponse.responses.length !== legacyTokens.length)) {
                paidDeliveryNeedsReview = true;
            }

            logger.info(
                `Push legado enviado. Sucesso: ` +
                `${legacyResponse.successCount}. Falhas: ` +
                `${legacyResponse.failureCount}.`,
            );
        }

        /*
         * Remove tokens que o Firebase informou
         * que não são mais válidos.
         */
        if (tokensToDelete.size > 0) {
            await Promise.all(
                Array.from(tokensToDelete)
                    .map((token) =>
                        db
                            .collection(
                                "notificationTokens",
                            )
                            .doc(token)
                            .delete()
                            .catch((error) => {
                                logger.error(
                                    "Erro ao remover token inválido:",
                                    error,
                                );
                            }),
                    ),
            );
        }

        logger.info(
            `Processamento do pedido ${orderId} concluído. ` +
            `Loja: ${lojaId}. ` +
            `Android: ${androidTokens.length}. ` +
            `Legados: ${legacyTokens.length}.`,
        );
        if (notificationAttemptRef) await notificationAttemptRef.update({
            state: paidDeliveryNeedsReview ? 'REVIEW' : 'SENT', completedAt: FieldValue.serverTimestamp(),
        });
    } catch (error) {
        if (notificationAttemptRef) await notificationAttemptRef.update({
            state: 'REVIEW', completedAt: FieldValue.serverTimestamp(),
        }).catch((updateError) => logger.error('Falha ao registrar resultado do push:', updateError));
        logger.error(
            "Erro ao enviar notificações de novo pedido:",
            error,
        );
    }
});

Object.assign(exports, createCaixaFunctions({
    admin,
    db,
    onCall: onActiveUserCall,
    onDocumentWritten,
    HttpsError,
    logger,
}));

Object.assign(exports, createEntreLojasFunctions({
    admin,
    db,
    onCall: onActiveUserCall,
    HttpsError,
    logger,
}));

Object.assign(exports, createFiscalFunctions({
    admin,
    db,
    onCall: onActiveUserCall,
    HttpsError,
    logger,
    verifyManagementAccess,
    verifyStoreReadAccess,
    userHasAccessToStores,
    STORE_ALL_KEY,
}));
