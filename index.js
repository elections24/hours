'use strict';
const {initializeApp} = require('firebase-admin/app');
const {getAuth} = require('firebase-admin/auth');
const {getAppCheck} = require('firebase-admin/app-check');
const {getFirestore, FieldValue} = require('firebase-admin/firestore');
const {onRequest} = require('firebase-functions/v2/https');
const {onDocumentWrittenWithAuthContext} = require('firebase-functions/v2/firestore');
const {defineString, defineSecret} = require('firebase-functions/params');
const logger = require('firebase-functions/logger');
const {Rejection, check, assignment, digest, signRequest, verifyReceipt} = require('./media');

initializeApp();
const db = getFirestore();
const secret = defineSecret('EYES_MEDIA_SECRET');
const key = defineString('EYES_MEDIA_KEY');
const appId = defineString('EYES_WEB_APP_ID');
const preset = defineString('EYES_SIGNED_PRESET');
const cloud = defineString('EYES_MEDIA_CLOUD');

async function authorize(req) {
  check(req.method === 'POST',405);
  check(req.is('application/json') && req.rawBody.length <= 4096 &&
    req.body && ['sign','confirm'].includes(req.body.action),400);
  const token = req.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1];
  const appToken = req.get('X-Firebase-AppCheck');
  check(token && appToken,401);
  try {
    const client = await getAppCheck().verifyToken(appToken);
    check(client.appId === appId.value(),403);
    const account = await getAuth().verifyIdToken(token,true);
    check(/^[a-zA-Z0-9_-]{1,128}$/.test(account.uid),403);
    return account.uid;
  } catch { throw new Rejection(401); }
}

async function loadScope(tx,uid) {
  const profiles = ['users','electionAgents','agentDeviceBindings'].map(name=>db.collection(name).doc(uid));
  const docs = await tx.getAll(...profiles);
  return assignment(uid,...docs.map(doc=>doc.data()));
}

async function quota(uid,now) {
  const ref = db.collection('mediaLimits').doc(digest(uid));
  await db.runTransaction(async tx => {
    const old = (await tx.get(ref)).data();
    const minute = Math.floor(now / 60000);
    const count = old?.minute === minute ? old.count+1 : 1;
    check(count <= 60,429);
    tx.set(ref,{minute,count,expiresAt:new Date(now+86400000)});
  });
}

async function handleUpload(uid,input,config) {
  const now = Date.now();
  await quota(uid,now);
  if (input.action === 'sign') {
    return db.runTransaction(async tx => {
      const scope = await loadScope(tx,uid);
      const {params,record} = signRequest(input,scope,config,now);
      tx.set(db.collection('mediaTickets').doc(params.public_id),record);
      return {params};
    });
  }
  check(input.action === 'confirm' && typeof input.id === 'string' && /^eyes_[a-f0-9]{64}$/.test(input.id));
  const ticketRef = db.collection('mediaTickets').doc(input.id);
  const receiptRef = db.collection('verifiedMedia').doc(input.id);
  return db.runTransaction(async tx => {
    const scope = await loadScope(tx,uid);
    const [ticket, prior] = await tx.getAll(ticketRef,receiptRef);
    const data = verifyReceipt(input,ticket.data(),scope,config,now);
    if (prior.exists) {
      check(prior.get('uid') === uid && prior.get('url') === data.url,409);
    } else {
      tx.create(receiptRef,{...data, confirmedAt:FieldValue.serverTimestamp()});
    }
    return {url:data.url};
  });
}

exports.eyesMedia = onRequest({
  region:'us-central1',secrets:[secret],maxInstances:20,timeoutSeconds:30
}, async (req,res) => {
  res.set('Cache-Control','no-store');
  try {
    const uid = await authorize(req);
    const config = {key:key.value(),secret:secret.value(),cloud:cloud.value(),preset:preset.value()};
    check(Object.values(config).every(Boolean),503);
    const response = await handleUpload(uid,req.body,config);
    res.status(200).json(response);
  } catch(error) {
    const status = error instanceof Rejection ? error.status : 503;
    logger.warn('eyes_media_refused',{status});
    res.status(status).json({error:'Media request could not be approved.'});
  }
});

// The event identifier makes retries idempotent. Omit names, contacts, tokens and media URLs.
function audit(collection) {
  return onDocumentWrittenWithAuthContext({
    document:collection+'/{id}',region:'us-central1',retry:true,maxInstances:20
  },async event => {
    if (!event.data) return;
    const {before,after} = event.data;
    const action = !before.exists ? 'created' : after.exists ? 'changed' : 'deleted';
    const record = {
      collection,action,documentHash:digest(event.params.id),
      actorHash:event.authId ? digest(event.authId) : null,
      actorType:event.authType || 'unknown', eventTime:event.time,
      beforeHash:before.exists ? digest(JSON.stringify(before.data())) : null,
      afterHash:after.exists ? digest(JSON.stringify(after.data())) : null
    };
    try {
      await db.collection('securityAudit').doc(digest(event.source+'|'+event.id)).create(record);
    } catch(error) {
      if(error.code === 6) return;
      throw error;
    }
    if (action !== 'created' || after.data()?.role === 'super_admin') {
      logger.warn('eyes_sensitive_change',{collection,action,eventId:event.id});
    }
  });
}
exports.auditUsers = audit('users');
exports.auditAssignments = audit('electionAgents');
exports.auditResults = audit('ec8aResults');
exports.auditUploads = audit('evidenceUploads');
exports.auditUnitReports = audit('pollingUnitReports');
exports.auditWardReports = audit('wardEvidenceOfLoss');
exports.auditLgaReports = audit('lgaEvidenceUploads');
exports.auditStateReports = audit('stateEvidenceUploads');
exports.auditWardCollations = audit('wardCollations');
exports.auditLgaCollations = audit('lgaCollations');
exports.auditStateCollations = audit('stateCollations');
