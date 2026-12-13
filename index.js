'use strict';

const { initializeApp } = require('firebase-admin/app');
const { getFirestore, FieldValue } = require('firebase-admin/firestore');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
initializeApp();
const db = getFirestore();

const electionType = 'presidential';
const candidateName = 'PRESIDENT BOLA AHMED BOLA TINUBU';
// Keep the existing candidate ID when the dashboard uses an earlier display name.
const candidateNames = new Set([
  candidateName,
  'CHIEF BOLA AHMED TINUBU',
  'PRESIDENT BOLA AHMED TINUBU',
  'BOLA AHMED TINUBU'
]);

function invalid(message = 'Check the selected election and polling unit.') {
  throw new HttpsError('invalid-argument', message);
}

function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max ||
      /[\u0000-\u001f\u007f]/.test(value)) invalid('Enter a valid ' + label + '.');
  return value.trim();
}

function id(value) {
  const key = text(value, 'selection', 512);
  if (key.includes('/') || key === '.' || key === '..') invalid();
  return key;
}

function recordName(row) {
  return String(row.candidateName ?? row.name ?? row.pollingUnitName ?? row.wardName ??
    row.lgaName ?? row.stateName ?? row.label ?? row.id).trim();
}

// Recheck the assignment in the write transaction, even after a successful page load.
async function verifyCandidate(data, transaction) {
  if (data.electionType !== electionType || data.candidateName !== candidateName || data.districtCode) {
    invalid('This link is for the listed presidential candidate only.');
  }
  const query = db.collection('candidates').where('electionType', '==', electionType);
  const snapshot = transaction ? await transaction.get(query) : await query.get();
  const matches = records(snapshot).filter(row =>
    candidateNames.has(recordName(row).replace(/\s+/g, ' ').toUpperCase())
  );
  if (matches.length !== 1) {
    throw new HttpsError('failed-precondition', 'The coordinator must confirm the presidential candidate record.');
  }
  const candidate = matches[0];
  if (data.candidateId !== undefined && data.candidateId !== candidate.id) {
    invalid('This candidate does not match the registration link.');
  }
  return candidate;
}

function active(row) {
  return row.active !== false && !['disabled', 'inactive'].includes(row.status);
}

function asRecord(snapshot) {
  if (!snapshot.exists) invalid();
  const row = {...snapshot.data(), id: snapshot.id};
  if (!active(row)) invalid('This selection is no longer available. Refresh the page and try again.');
  return row;
}

function records(snapshot) {
  return snapshot.docs.map(doc => ({...doc.data(), id: doc.id})).filter(active);
}

function belongs(row, key, parent) {
  return String(row[key] ?? row.parentCode ?? '').trim() === parent;
}

async function children(collection, key, parent) {
  const source = db.collection(collection);
  const snapshots = await Promise.all([key, 'parentCode'].map(field =>
    source.where(field, '==', parent).get()
  ));
  const unique = new Map();
  for (const row of snapshots.flatMap(records)) {
    if (belongs(row, key, parent)) unique.set(row.id, row);
  }
  return [...unique.values()];
}

// Check the assignment before allowing the browser to create an account.
async function choices(data) {
  switch (data.list) {
    case 'registration':
      await verifyCandidate(data);
      return records(await db.collection('geographyStates').get());
    case 'lgas':
      return children('geographyLGAs', 'stateCode', id(data.stateCode));
    case 'wards':
      return children('geographyWards', 'lgaCode', id(data.lgaCode));
    case 'units':
      return children('geographyPollingUnits', 'wardCode', id(data.wardCode));
    default:
      invalid('Unknown registration list.');
  }
}

function verifyParents(lga, ward, unit, state) {
  if (!belongs(lga, 'stateCode', state.id) || !belongs(ward, 'lgaCode', lga.id) ||
      !belongs(unit, 'wardCode', ward.id)) invalid();
  for (const row of [ward, unit]) {
    if (row.stateCode && String(row.stateCode).trim() !== state.id) invalid();
  }
  if (unit.lgaCode && String(unit.lgaCode).trim() !== lga.id) invalid();
}

async function register(auth, data) {
  if (!auth?.uid || !auth.token?.email || auth.token.firebase?.sign_in_provider !== 'password') {
    throw new HttpsError('unauthenticated', 'Use your own email and password to register.');
  }
  const uid = id(auth.uid);
  const email = auth.token.email.trim().toLowerCase();
  const fullName = text(data.fullName, 'full name', 150);
  const username = text(data.username, 'username', 80);
  const phone = text(data.phone, 'phone number', 64);
  const userRef = db.collection('users').doc(uid);
  const agentRef = db.collection('electionAgents').doc(uid);
  const contactRef = db.collection('wardPollingContacts').doc(uid);
  const stateRef = db.collection('geographyStates').doc(id(data.stateCode));
  const lgaRef = db.collection('geographyLGAs').doc(id(data.lgaCode));
  const wardRef = db.collection('geographyWards').doc(id(data.wardCode));
  const unitRef = db.collection('geographyPollingUnits').doc(id(data.pollingUnitCode));

  return db.runTransaction(async tx => {
    const candidate = await verifyCandidate(data, tx);
    const candidateId = candidate.candidateId || candidate.id;
    const [user, agent] = await tx.getAll(userRef, agentRef);
    const activation = {active:true, status:'active', updatedAt:FieldValue.serverTimestamp()};
    if (user.exists || agent.exists) {
      const profiles = [user.data(), agent.data()];
      const sameRequest = profiles.every(saved => {
        return saved?.registrationSource === 'pu_self_service' && saved.uid === uid &&
          saved.role === 'agent' && saved.agentRole === 'polling_unit_agent' && saved.candidateId === candidateId &&
          saved.electionType === electionType && saved.registrationCandidateId === candidate.id &&
          saved.geography?.pollingUnitCode === unitRef.id && saved.geography.stateCode === stateRef.id &&
          saved.geography.wardCode === wardRef.id && saved.geography.lgaCode === lgaRef.id &&
          saved.email === email && saved.fullName === fullName && saved.username === username && saved.phone === phone;
      });
      // A lost response can be retried. Only matching registrations from the previous
      // portal can transition from pending. Never reactivate a disabled account.
      if (sameRequest && profiles.every(p => p.active === true && p.status === 'active')) {
        return {status:'active'};
      }
      if (!sameRequest || !profiles.every(p => p.active === false && p.status === 'pending')) {
        throw new HttpsError('already-exists', 'This account already has a profile. Contact your coordinator if it needs a change.');
      }
    }
    const [state, lga, ward, unit] = (await tx.getAll(stateRef, lgaRef, wardRef, unitRef)).map(asRecord);
    verifyParents(lga, ward, unit, state);
    tx.set(contactRef, {
      fullName, phone, candidateId, electionType,
      stateCode:state.id, lgaCode:lga.id, wardCode:ward.id, pollingUnitCode:unit.id
    });
    if (user.exists) {
      tx.update(userRef, activation);
      tx.update(agentRef, activation);
      return {status:'active'};
    }
    const geography = {};
    const assignedScope = {};
    const levels = {state, lga, ward, pollingUnit: unit, senatorialZone: null, federalConstituency: null};
    for (const [name, place] of Object.entries(levels)) {
      geography[name] = place ? recordName(place) : null;
      geography[name + 'Code'] = assignedScope[name + 'Code'] = place?.id ?? null;
    }
    const profile = {
      uid, email, username, fullName, phone, role:'agent',
      agentRole:'polling_unit_agent', agentRoleLabel:'Polling Unit Agent',
      electionType, electionName:'Presidential Election',
      candidateId, candidateName,
      candidateNameNormalized:candidateName.toLowerCase(),
      geography, assignedScope, ...activation, assignmentNotes:null,
      registrationSource:'pu_self_service', registrationCandidateId:candidate.id,
      createdBy:uid, createdAt:FieldValue.serverTimestamp()
    };
    tx.create(userRef, profile);
    tx.create(agentRef, profile);
    return {status:'active'};
  });
}

exports.puRegistration = onCall({region:'us-central1', maxInstances:20}, async request => {
  const data = request.data;
  if (data?.action === 'register') return register(request.auth, data);
  if (data?.action !== 'choices') invalid('Unknown action.');
  const rows = await choices(data);
  return {items: rows.map(row => {
    const item = {id: row.id, name: recordName(row)};
    if (data.list === 'units' && row.code) item.code = String(row.code);
    return item;
  })};
});
