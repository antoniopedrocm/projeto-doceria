'use strict';

const {buildNewOrderData, profileCanReceiveOrder, isAlarmPauseActive} = require('./new-order-notifications');

const SOURCE = 'android_order_terminal';
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const safeId = (value) => typeof value === 'string' && value.length > 0 &&
    value.length <= 180 && !/[\/\s]/.test(value) && value !== '.' && value !== '..';
const revision = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : 0;
const millis = (value) => {
  const ms = value && typeof value.toMillis === 'function' ? value.toMillis() : Number(value);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
};

function nativeToken(snapshot) {
  const data = snapshot.data() || {};
  if (data.registrationSource !== SOURCE || typeof data.token !== 'string' ||
      !data.token.trim() || data.token.trim().length > 4096 ||
      data.token.trim() === snapshot.id || data.token.trim().startsWith('android_terminal_')) return '';
  return data.token.trim();
}

function validSession(data, session, storeId, now) {
  return session?.status === 'active' && data.status === 'active' &&
      session.uid === data.uid && session.sessionId === data.sessionId &&
      typeof data.installationId === 'string' && Boolean(data.installationId.trim()) &&
      session.installationId === data.installationId &&
      typeof data.installationSecretHash === 'string' &&
      Boolean(data.installationSecretHash.trim()) &&
      session.installationSecretHash === data.installationSecretHash &&
      data.activeStoreId === storeId && session.activeStoreId === storeId &&
      revision(data.contextRevision) > 0 &&
      revision(data.contextRevision) === revision(session.contextRevision) &&
      (millis(session.expiresAt) || millis(session.expiresAtMillis)) > now;
}

async function loadPaidAndroidRecipients({db, tokenDocs, storeId, now = Date.now()}) {
  if (!safeId(storeId) || storeId === '__all__') return [];
  const byToken = new Map();
  const conflicts = new Set();
  for (const snapshot of tokenDocs) {
    const d = snapshot.data() || {};
    if (d.platform !== 'android' || d.status !== 'active') continue;
    const token = nativeToken(snapshot);
    if (!token) continue;
    const binding = JSON.stringify([d.uid, d.sessionId, d.activeStoreId, d.installationId, revision(d.contextRevision)]);
    if (byToken.has(token) && byToken.get(token) !== binding) conflicts.add(token);
    byToken.set(token, binding);
  }
  const candidates = tokenDocs.filter((snapshot) => {
    const doc = snapshot.data() || {};
    return doc.platform === 'android' && doc.status === 'active' && doc.activeStoreId === storeId &&
        nativeToken(snapshot) && !conflicts.has(nativeToken(snapshot)) && safeId(doc.uid) && SESSION_ID.test(doc.sessionId || '') &&
        revision(doc.contextRevision);
  });
  const grouped = new Map();
  const rejectedDuplicates = new Set();
  const tokenByBinding = new Map();
  for (let offset = 0; offset < candidates.length; offset += 50) {
    const chunk = candidates.slice(offset, offset + 50);
    const refs = chunk.map((snap) => {
      const d = snap.data();
      const user = db.collection('users').doc(d.uid);
      return [user, db.collection('customProfiles').doc(d.uid), user.collection('androidOrderTerminalSessions').doc(d.sessionId)];
    });
    const flat = refs.flat();
    const snapshots = new Map((await db.getAll(...new Map(flat.map(ref => [ref.path, ref])).values()))
        .map((snap) => [snap.ref.path, snap]));
    chunk.forEach((snap, i) => {
      const d = snap.data();
      const [profile, custom, session] = refs[i].map(ref => snapshots.get(ref.path)?.data());
      if (!profileCanReceiveOrder(profile, storeId, custom) || !validSession(d, session, storeId, Math.max(now, Date.now()))) return;
      const token = nativeToken(snap);
      const previous = grouped.get(token);
      if (previous && (previous.uid !== d.uid || previous.sessionId !== d.sessionId ||
          previous.contextRevision !== revision(d.contextRevision))) rejectedDuplicates.add(token);
      const binding = JSON.stringify([d.uid, d.sessionId, d.installationId, revision(d.contextRevision)]);
      const boundToken = tokenByBinding.get(binding);
      if (boundToken && boundToken !== token) {rejectedDuplicates.add(boundToken);rejectedDuplicates.add(token);}
      if (!boundToken) tokenByBinding.set(binding, token);
      grouped.set(token, {token, uid: d.uid, sessionId: d.sessionId, contextRevision: revision(d.contextRevision)});
    });
  }
  const recipients = [...grouped.values()].filter(d => !rejectedDuplicates.has(d.token));
  if (!recipients.length) return recipients;
  const pauses = new Map();
  const uniqueUsers = [...new Set(recipients.map(d => d.uid))];
  for (let offset = 0; offset < uniqueUsers.length; offset += 100) {
    const refs = uniqueUsers.slice(offset, offset + 100).map(uid =>
      db.collection('users').doc(uid).collection('alarmPauses').doc(storeId));
    const results = new Map((await db.getAll(...refs)).map(s => [s.ref.path, s.data()]));
    refs.forEach((ref, i) => {
      const pause = results.get(ref.path);
      pauses.set(uniqueUsers[offset + i], isAlarmPauseActive(pause, now) ? millis(pause.pausedUntil) : 0);
    });
  }
  return recipients.map(d => ({...d, pausedUntil: pauses.get(d.uid) || 0}));
}

function buildPaidAndroidMessage({recipient, eventId, order, orderId, storeId, orderRevision, pendingCount, storeOpen, storeName}) {
  return {
    token: recipient.token,
    data: {
      ...buildNewOrderData({orderId, storeId, order}),
      eventId: String(eventId),
      targetUid: recipient.uid,
      sessionId: recipient.sessionId,
      contextRevision: String(recipient.contextRevision),
      revision: String(orderRevision),
      pendingCount: String(pendingCount),
      storeOpen: String(storeOpen),
      pausedUntil: String(recipient.pausedUntil),
      storeName: String(storeName || storeId).slice(0, 180),
      alertAllowed: String(storeOpen && pendingCount > 0 && !recipient.pausedUntil),
    },
    android: {priority: 'high', ttl: 600000, restrictedPackageName: 'br.com.anaguimaraes.doceria'},
  };
}

module.exports = {nativeToken, loadPaidAndroidRecipients, buildPaidAndroidMessage};