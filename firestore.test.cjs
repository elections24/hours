'use strict';
// Only run with the Firestore emulator in a synthetic project.
const {test,before,after} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {readFileSync} = require('node:fs');
const {initializeTestEnvironment, assertSucceeds, assertFails} = require('@firebase/rules-unit-testing');
const {getDoc, getDocs, collection, query, where, setDoc, writeBatch, doc, updateDoc, deleteDoc, serverTimestamp} = require('firebase/firestore');
let env;
const agentUid='fixture';
const scope={agentUid,electionType:'presidential',candidateId:'fixture',stateCode:'01',lgaCode:'02',wardCode:'03',pollingUnitCode:'004'};
const id='pu-'+createHash('sha256').update(JSON.stringify([scope,'ec8a-form'])).digest('hex');
const path='ec8aResults/'+id;
const profile={...scope,uid:agentUid,geography:{...scope},role:'agent',agentRole:'polling_unit_agent',active:true,status:'active'};
const parties='A AA AAC ADC ADP APC APGA APM APP BP LP NNPP NRM PDP PRP SDP YPP ZLP'.split(' ');
const sheet=()=>({...scope,geography:profile.geography,agentRole:'polling_unit_agent',role:'polling_unit_agent',
  userId:agentUid,formType:'EC8A-Polling-Unit',reportType:'successful_election',status:'submitted',createdAt:serverTimestamp(),
  partyResults:parties.map((party,i)=>({party,votes:i===0?9:0})),ballotAccounting:{
    voters:14,accreditedVoters:10,ballotPapersIssued:14,unusedBallotPapers:4,spoiltBallotPapers:0,
    rejectedBallots:1,totalValidVotes:9,totalUsedBallotPapers:10
  }});
const db=()=>env.authenticatedContext(agentUid).firestore();
before(async()=>{
  assert.match(process.env.FIRESTORE_EMULATOR_HOST||'',/^(localhost|127[.]0[.]0[.]1):8080$/);
  env=await initializeTestEnvironment({projectId:'demo-eyes-security',firestore:{
    host:'127.0.0.1',port:8080,rules:readFileSync(__dirname+'/../website/firestore.rules','utf8')
  }});
  await env.withSecurityRulesDisabled(async ctx=>{
    const admin=ctx.firestore();
    for(const [target,record] of [
      ['users/'+agentUid,profile],['electionAgents/'+agentUid,profile],
      ['agentDeviceBindings/'+agentUid,{uid:agentUid,status:'active',deviceId:'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'}],
      ['users/reviewer',{role:'super_admin',active:true,status:'active'}],
      ['users/retired',{role:'super_admin',active:false,status:'disabled'}],
      ['securityAudit/entry',{action:'created'}]
    ]) await setDoc(doc(admin,target),record);
  });
});
after(async()=>{if(env)await env.cleanup();});
test('Signed-out users cannot read contact profiles',async()=>{
  await assertFails(getDoc(doc(env.unauthenticatedContext().firestore(),'users/fixture')));
});
test('First factor alone cannot read the audit log',async()=>{
  await assertFails(getDoc(doc(env.authenticatedContext('reviewer',{email_verified:true}).firestore(),'securityAudit/entry')));
});
const secondFactor={email_verified:true,firebase:{sign_in_provider:'password',sign_in_second_factor:'totp'}};
test('Active administrator with a second factor can read the audit log',async()=>{
  await assertSucceeds(getDoc(doc(env.authenticatedContext('reviewer',secondFactor).firestore(),'securityAudit/entry')));
});
test('Suspended administrator is denied',async()=>{
  await assertFails(getDoc(doc(env.authenticatedContext('retired',secondFactor).firestore(),'securityAudit/entry')));
});
test('Clients cannot write receipts or audit logs',async()=>{
  for(const group of ['securityAudit','mediaTickets','verifiedMedia','mediaLimits']) {
    await assertFails(setDoc(doc(db(),group+'/fixture'),{status:'added'}));
  }
});
for(const [name,change] of [
  ['negative votes with a matching sum',d=>{d.partyResults[17].votes=-1;d.partyResults[0].votes=10;}],
  ['wrong last party',d=>d.partyResults[17].party='A'],
  ['missing party',d=>d.partyResults.pop()],
  ['unmatched nested geography',d=>d.geography={...d.geography,wardCode:'04'}],
  ['wrong unit',d=>d.pollingUnitCode='005'],
  ['different candidate',d=>d.candidateId='other'],
  ['ballots exceed accreditation',d=>d.ballotAccounting.accreditedVoters=9],
  ['sum disagrees',d=>d.partyResults[0].votes=8],
  ['duplicate party',d=>d.partyResults[1].party='A'],
  ['noninteger votes',d=>d.partyResults[0].votes=8.5]
]) test('Decline '+name,async()=>{
  const data=sheet();
  change(data);
  await assertFails(setDoc(doc(db(),path),data));
});
for (const [name,target,patch] of [
  ['suspended account','users/'+agentUid,{active:false}],
  ['inactive assignment','electionAgents/'+agentUid,{status:'disabled'}],
  ['inactive device binding','agentDeviceBindings/'+agentUid,{status:'disabled'}],
  ['different device owner','agentDeviceBindings/'+agentUid,{uid:'other'}]
]) test('Block results for '+name,async()=>{
  await env.withSecurityRulesDisabled(async context=>{
    const ref = doc(context.firestore(),target);
    const previous = await getDoc(ref);
    try {
      await updateDoc(ref,patch);
      await assertFails(setDoc(doc(db(),path),sheet()));
    } finally {
      await setDoc(ref,previous.data());
    }
  });
});

test('All 18 party rows contribute to a consistent result',async()=>{
  const data = sheet();
  data.partyResults.forEach((row,i)=>{row.votes=i+1;});
  Object.assign(data.ballotAccounting,{
    voters:200,accreditedVoters:180,ballotPapersIssued:200,unusedBallotPapers:28,
    totalValidVotes:171,totalUsedBallotPapers:172
  });
  await assertSucceeds(setDoc(doc(db(),path),data));
  await env.withSecurityRulesDisabled(context=>deleteDoc(doc(context.firestore(),path)));
});

test('A consistent result is accepted exactly once with its assigned identifier',async()=>{
  await assertFails(setDoc(doc(db(),path+'-different'),sheet()));
  await assertSucceeds(setDoc(doc(db(),path),sheet()));
  await assertFails(setDoc(doc(db(),path),sheet()));
  await assertFails(updateDoc(doc(db(),path),{status:'changed'}));
  await assertFails(deleteDoc(doc(db(),path)));
});

function claim(uid, geography, proof) {
  const code = geography.inecCode;
  const marker = 'puOccupancy/'+code.replaceAll('/','_');
  const {stateCode,lgaCode,wardCode,pollingUnitCode} = geography;
  const assignedScope = {stateCode,lgaCode,wardCode,pollingUnitCode};
  const email = uid+'@example.invalid';
  const client = env.authenticatedContext(uid,{email,firebase:{sign_in_provider:'password'}}).firestore();
  const batch = writeBatch(client);
  const candidateId = 'presidential__president-bola-ahmed-bola-tinubu';
  const person = {
    uid,email,username:uid,fullName:'Test Agent',phone:'00000000000',
    role:'agent',agentRole:'polling_unit_agent',agentRoleLabel:'Polling Unit Agent',
    status:'active',active:true,registrationSource:proof ? 'pu_directory_v2' : 'pu_direct_v1',
    createdBy:uid,createdAt:serverTimestamp(),updatedAt:serverTimestamp(),
    candidateId,registrationCandidateId:candidateId,candidateName:'PRESIDENT BOLA AHMED BOLA TINUBU',
    electionType:'presidential',electionName:'Presidential Election',
    inecCode:code,geography,assignedScope
  };
  batch.set(doc(client,marker),{code,ward:code.slice(0,8)});
  batch.set(doc(client,'users',uid),proof ? {...person,directoryProof:proof} : person);
  batch.set(doc(client,'electionAgents',uid),person);
  batch.set(doc(client,'wardPollingContacts',uid),{
    ...assignedScope,fullName:person.fullName,phone:person.phone,candidateId,electionType:person.electionType
  });
  return batch.commit();
}

// Exercise the same four-document commit used by polling-unit-registration.html.
test('Two simultaneous polling unit claims produce one complete assignment', async () => {
  const code = '01/02/03/004';
  const geography = {
    stateCode:'state', lgaCode:'lga', wardCode:'ward', pollingUnitCode:'unit',
    state:'State', lga:'District', ward:'Ward', pollingUnit:'School', inecCode:code
  };
  const {stateCode,lgaCode,wardCode} = geography;
  await env.withSecurityRulesDisabled(async context => {
    const admin = context.firestore();
    const places = {
      'geographyStates/state': {name:'State',inecCode:'01'},
      'geographyLGAs/lga': {name:'District',inecCode:'01/02',stateCode},
      'geographyWards/ward': {name:'Ward',inecCode:'01/02/03',lgaCode},
      'geographyPollingUnits/unit': {name:'School',inecCode:code,wardCode}
    };
    for (const [target,record] of Object.entries(places)) {
      await setDoc(doc(admin,target),record);
    }
  });
  const marker = 'puOccupancy/01_02_03_004';
  const users = ['claimant1','claimant2'];
  const results = await Promise.allSettled(users.map(uid=>claim(uid,geography)));
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.code,'permission-denied');
  await env.withSecurityRulesDisabled(async context => {
    const admin = context.firestore();
    assert.deepEqual((await getDoc(doc(admin,marker))).data(),{code,ward:code.slice(0,8)});
    for (const [index,uid] of users.entries()) {
      for (const group of ['users','electionAgents','wardPollingContacts']) {
        const record = await getDoc(doc(admin,group,uid));
        assert.equal(record.exists(),results[index].status==='fulfilled');
      }
    }
  });
});

test('Only matching server receipts authorise polling unit uploads', async () => {
  const client = db();
  const publicId = 'eyes_'+'a'.repeat(64);
  const url = 'https://res.cloudinary.com/hjdnytcb/image/upload/v1/'+publicId+'.jpg';
  const evidence = {
    ...scope,geography:profile.geography,role:profile.agentRole,agentRole:profile.agentRole,
    userId:agentUid,status:'uploaded',cloudinaryPublicId:publicId,cloudinaryUrl:url,cloudinaryResourceType:'image'
  };
  const ref = doc(client,'evidenceUploads/photo');
  const receipt = {...scope,role:profile.agentRole,url,type:'image'};
  await assertFails(setDoc(ref,evidence));
  for (const uid of ['other',agentUid]) {
    await env.withSecurityRulesDisabled(async context => {
      await setDoc(doc(context.firestore(),'verifiedMedia',publicId),{...receipt,uid});
    });
    if (uid !== agentUid) await assertFails(setDoc(ref,evidence));
  }
  await assertFails(setDoc(ref,{...evidence,cloudinaryUrl:url.replace('.jpg','.png')}));
  await assertSucceeds(setDoc(ref,evidence));
});

test('State and LGA officers can query assigned results and evidence only', async () => {
  const assigned = {stateCode:scope.stateCode,lgaCode:scope.lgaCode};
  const stateRole = 'state_situation_room_officer';
  const localRole = 'lga_situation_room_officer';
  await env.withSecurityRulesDisabled(async context => {
    const admin = context.firestore();
    for (const [uid,agentRole] of [['stateReader',stateRole],['localReader',localRole]]) {
      const geo = agentRole === stateRole ? {stateCode:assigned.stateCode} : assigned;
      const officer = {
        uid,role:'agent',agentRole,active:true,status:'active',geography:geo,assignedScope:geo,
        electionType:scope.electionType,candidateId:scope.candidateId
      };
      for (const group of ['users','electionAgents']) await setDoc(doc(admin,group,uid),officer);
    }
    await setDoc(doc(admin,'ec8aResults/elsewhere'),{...scope,stateCode:'other'});
    await setDoc(doc(admin,'ec8aResults/anotherDistrict'),{...scope,lgaCode:'other'});
    await setDoc(doc(admin,'ec8aResults/otherCandidate'),{...scope,candidateId:'other'});
    await setDoc(doc(admin,'ec8aResults/otherElection'),{...scope,electionType:'other'});
  });
  for (const uid of ['stateReader','localReader']) {
    const client = env.authenticatedContext(uid).firestore();
    const filters = ['electionType','candidateId','stateCode'];
    if (uid === 'localReader') filters.push('lgaCode');
    for (const group of ['ec8aResults','evidenceUploads']) {
      const feed = query(collection(client,group),...filters.map(field=>where(field,'==',scope[field])));
      const records = await assertSucceeds(getDocs(feed));
      const expected = group === 'evidenceUploads' ? ['photo'] : [id];
      if (group === 'ec8aResults' && uid === 'stateReader') expected.push('anotherDistrict');
      assert.deepEqual(records.docs.map(item=>item.id).sort(),expected.sort());
    }
    for (const key of ['elsewhere','otherCandidate','otherElection']) {
      await assertFails(getDoc(doc(client,'ec8aResults',key)));
    }
    if (uid === 'localReader') await assertFails(getDoc(doc(client,'ec8aResults/anotherDistrict')));
  }
});

// Rebuild proofs from the first block in the shipped offline directory.
function directoryUnit(position = 0) {
  const html = readFileSync(__dirname+'/../website/public/polling-unit-registration.html','utf8');
  const embedded = id => JSON.parse(html.split('id="'+id+'">')[1].split('</script>')[0]);
  const index = embedded('directoryIndex');
  const state = embedded('geo-Abia');
  const hash = text => createHash('sha256').update(text).digest('hex');
  let nodes = [];
  let selected;
  block: for (const lga of state.lgas) {
    for (const ward of lga.wards) {
      for (const [unit,name] of ward.units) {
        const code = [state.code,lga.code,ward.id,unit].join('/');
        if (nodes.length===position) selected = {state:state.name,lga:lga.name,ward:ward.name,pollingUnit:name,inecCode:code};
        nodes.push(hash('L'+[code,state.name,lga.name,ward.name,name].join('~')));
        if (nodes.length === 512) break block;
      }
    }
  }
  const proof = [];
  while (nodes.length > 1) {
    proof.push(nodes.slice(0,position).join(''),nodes.slice(position+1,8).join(''));
    position = 0;
    const next = [];
    for (let i=0; i<nodes.length; i+=8) next.push(hash('B'+nodes.slice(i,i+8).join('')));
    nodes = next;
  }
  assert.equal(index.levels[0][0],nodes[0]);
  for (const level of index.levels) {
    const group = level.slice(0,8);
    while (group.length<8) group.push(group.at(-1));
    proof.push('',group.slice(1).join(''));
  }
  const id = 'INEC_'+selected.inecCode.replaceAll('/','_');
  const geography = {...selected,stateCode:id.slice(0,7),lgaCode:id.slice(0,10),wardCode:id.slice(0,13),pollingUnitCode:id};
  return {geography,proof};
}

test('Registration from the packaged directory validates the unit proof', async () => {
  const {geography,proof} = directoryUnit();
  const invalid = [...proof];
  invalid[1] = '0'.repeat(invalid[1].length);
  await assertFails(claim('directoryUser',geography,invalid));
  await assertSucceeds(claim('directoryUser',geography,proof));
});

test('A directory registration also works with a stored candidate', async () => {
  const {geography,proof} = directoryUnit(1);
  const key = 'presidential__president-bola-ahmed-bola-tinubu';
  await env.withSecurityRulesDisabled(async context=>{
    const admin = context.firestore();
    await setDoc(doc(admin,'candidates',key),{
      candidateId:key,candidateName:'PRESIDENT BOLA AHMED BOLA TINUBU',electionType:'presidential',active:true
    });
  });
  await assertSucceeds(claim('candidateUser',geography,proof));
});

function collationSignup(uid, roleFields, reservation, details) {
  const email = uid+'@example.invalid';
  const client = env.authenticatedContext(uid,{email,firebase:{sign_in_provider:'password'}}).firestore();
  const batch = writeBatch(client);
  const candidateId = 'presidential__president-bola-ahmed-bola-tinubu';
  const person = {
    uid,email,username:uid,fullName:'Test Officer',phone:'00000000000',
    role:'agent',active:true,status:'active',electionType:'presidential',electionName:'Presidential Election',
    createdBy:uid,createdAt:serverTimestamp(),updatedAt:serverTimestamp(),
    candidateId,registrationCandidateId:candidateId,candidateName:'PRESIDENT BOLA AHMED BOLA TINUBU',
    ...roleFields
  };
  batch.set(doc(client,reservation),details);
  for (const group of ['users','electionAgents']) batch.set(doc(client,group,uid),person);
  return batch.commit();
}

test('Public state collation registration reserves the state once',async()=>{
  const state = {
    agentRole:'state_collation_agent',agentRoleLabel:'State Collation Agent',
    registrationSource:'state_direct_v1',inecCode:'36',
    geography:{state:'Zamfara',stateCode:'INEC_36',inecCode:'36'},assignedScope:{stateCode:'INEC_36'}
  };
  const register = uid=>collationSignup(uid,state,'stateOccupancy/36',{code:'36'});
  await assertSucceeds(register('stateClaimant'));
  await assertFails(register('secondStateClaimant'));
});

test('An invalid national invitation cannot create a profile', async()=>{
  const national = {
    agentRole:'national_collation_agent',agentRoleLabel:'National Collation Agent',
    registrationSource:'national_direct_v1',geography:{scopeLevel:'national'},assignedScope:{scopeLevel:'national'}
  };
  const uid = 'nationalFixture';
  await assertFails(collationSignup(uid,national,'nationalRegistrationProof/'+uid,{invitation:'0'.repeat(64)}));
  await env.withSecurityRulesDisabled(async context=>{
    const admin = context.firestore();
    for (const group of ['users','electionAgents','nationalRegistrationProof']) {
      assert.equal((await getDoc(doc(admin,group,uid))).exists(),false);
    }
  });
});
