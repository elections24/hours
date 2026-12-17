'use strict';
const {initializeApp,applicationDefault}=require('firebase-admin/app');
const {getFirestore}=require('firebase-admin/firestore');
const {onCall,HttpsError}=require('firebase-functions/v2/https');
const {onDocumentCreated}=require('firebase-functions/v2/firestore');
const {createService}=require('./service');
const {readSheet}=require('./reader');
const {requireThat}=require('./validation');

initializeApp({credential:applicationDefault()});
const service=createService(getFirestore(),readSheet,process.env.EC8A_MODEL||'gemini-3.5-flash');
const runtime={region:'us-central1',timeoutSeconds:120,memory:'512MiB',maxInstances:10,concurrency:4};

// Also handles evidence synced by the offline queue after the dashboard closes.
exports.readUploadedEc8a=onDocumentCreated({...runtime,document:'evidenceUploads/{id}'},async event=>{
  const d=event.data?.data();
  if(d?.evidenceType!=='successful_ec8a_photo'||d.agentRole!=='polling_unit_agent'||
    d.status!=='uploaded'||typeof d.agentUid!=='string'||!d.agentUid||d.agentUid.includes('/'))return;
  try {
    await service.scanPhoto(d.agentUid,undefined,event.params.id);
  } catch(error) {
    if(!(error instanceof HttpsError))throw error;
    console.warn('Photo check deferred',error.code);
  }
});
exports.ec8aAssistant=onCall({...runtime,cors:['https://elections24.github.io']},async request=>{
  const uid=request.auth?.uid;
  requireThat(uid,'Sign in again.','unauthenticated');
  const d=request.data;
  requireThat(typeof d?.deviceId==='string' && typeof d.sourceId==='string' &&
    d.sourceId.length<=512 && !d.sourceId.includes('/'),'Missing device or evidence reference.');
  if(d.action==='scan')return service.scanPhoto(uid,d.deviceId,d.sourceId,d.retry===true);
  requireThat(d.action==='submit','Unknown operation.');
  const {deviceId,...input}=d;
  return service.submit(uid,deviceId,input);
});
