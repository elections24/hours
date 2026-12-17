'use strict';
const {randomUUID}=require('node:crypto');
const {FieldValue}=require('firebase-admin/firestore');
const {scopeFor,unitCode,clean,requireThat,matches,validateEvidence,preliminaryCheck,assess,digest}=require('./validation');

function createService(db,readSheet,model) {
  function scoped(table,scope) {
    let q=db.collection(table);
    for(const [key,value] of Object.entries(scope))q=q.where(key,'==',value);
    return q;
  }

  async function context(tx,uid,deviceId,sourceId) {
    const [profile,account,binding]=await tx.getAll(
      db.doc('electionAgents/'+uid),db.doc('users/'+uid),db.doc('agentDeviceBindings/'+uid));
    const agent=profile.data();
    const scope=scopeFor(uid,agent,account.data(),binding.data(),deviceId);
    const receiptId='pu-'+digest([scope,'ec8a']);
    const photos=await tx.get(scoped('evidenceUploads',scope).where('evidenceType','==','successful_ec8a_photo'));
    const saved=photos.docs.filter(d=>d.data().status==='uploaded');
    const photo=saved.find(d=>d.id===receiptId)||saved.sort((a,b)=>a.id.localeCompare(b.id))[0];
    requireThat((photo?.id||'')===sourceId,'The uploaded sheet has changed. Reopen the E-form.','failed-precondition');
    const geo=agent.geography;
    const unit=!scope.pollingUnitCode.includes('/') ? (await tx.get(db.doc('geographyPollingUnits/'+scope.pollingUnitCode))).data() : null;
    const codes=new Set([unit?.inecCode,unit?.code,geo.inecCode,agent.inecCode,scope.pollingUnitCode].map(unitCode).filter(Boolean));
    requireThat(codes.size<=1,'Conflicting polling unit codes in the directory.','failed-precondition');
    const assignedCode=[...codes][0]||'';
    const ref=db.doc('ec8aScans/'+receiptId);
    const stored=(await tx.get(ref)).data();
    const revision=photo ? digest([photo.id,photo.updateTime.toMillis(),photo.data().cloudinaryUrl,scope]) : '';
    const scan=stored?.revision===revision?stored:null;
    return {agent,account:account.data(),scope,ref,scan,photo,revision,assignedCode,geo};
  }

  async function scanPhoto(uid,deviceId,sourceId,retry=false) {
    requireThat(sourceId,'Upload your EC8A photograph first.');
    const ticket=randomUUID();
    const task=await db.runTransaction(async tx=>{
      const {ref,scope,scan,photo,revision,assignedCode}=await context(tx,uid,deviceId,sourceId);
      const now=Date.now();
      if(scan?.status==='ready')return {status:'ready',draft:scan.draft,assignedCode,check:preliminaryCheck(scan.draft)};
      if(scan?.status==='reading'&&scan.until>now)return {status:'reading'};
      const tries=scan?.tries||0;
      if(tries>=3 || (scan?.status==='failed'&&!retry))return {status:'failed'};
      tx.set(ref,{revision,ticket,sourceId,scope,tries:tries+1,status:'reading',until:now+105000,startedAt:FieldValue.serverTimestamp()});
      return {ref,scope,row:photo.data(),assignedCode,revision};
    });
    if(!task.ref)return task;
    let draft=null;
    try {
      const url=validateEvidence(task.scope,task.row);
      draft=await readSheet(url,model);
    } catch(error) {
      const reason=/^(model-\d+|photo|size|empty|incomplete)$/.test(error.message)?error.message:'unreadable';
      console.warn('EC8A image processing failed',reason);
    }
    return db.runTransaction(async tx=>{
      const current=await context(tx,uid,deviceId,sourceId);
      requireThat(current.scan?.ticket===ticket&&current.revision===task.revision,
        'The photo or assignment changed during reading.','aborted');
      const result={status:draft?'ready':'failed',draft,assignedCode:current.assignedCode,check:preliminaryCheck(draft)};
      tx.update(task.ref,{...result,model,finishedAt:FieldValue.serverTimestamp()});
      return result;
    });
  }

  async function submit(uid,deviceId,input) {
    return db.runTransaction(async tx=>{
      const {agent,account,geo,assignedCode,scope,photo,scan,ref}=await context(tx,uid,deviceId,input.sourceId);
      requireThat(matches(scope,input.scope),'Your assignment changed. Reload this page.','failed-precondition');
      const resultId='pu-'+digest([scope,'ec8a-form']);
      const resultRef=db.doc('ec8aResults/'+resultId);
      const signature=digest(input);
      const existing=await tx.get(resultRef);
      if(existing.exists){
        const prior=existing.data();
        requireThat(prior.submissionHash===signature&&prior.agentUid===uid,
          'This EC8A has already been submitted.','already-exists');
        return {id:resultId,reportType:prior.reportType,excess:prior.verification.excessVotes};
      }
      if(photo){
        requireThat(scan && (scan.status==='ready'||scan.status==='failed'),
          'Wait for the photo check to finish or retry reading the sheet.','failed-precondition');
        requireThat((scan.status==='ready')===input.assisted,'Reopen the form to review the latest photo check.','failed-precondition');
      }
      const result=assess(input,scan?.draft,scope,assignedCode);
      const identity=[scope.electionType,scope.candidateId,assignedCode||[scope.stateCode,scope.lgaCode,scope.wardCode,scope.pollingUnitCode]];
      const lock=db.doc('ec8aUnitReceipts/'+digest(identity));
      const {agentUid,...unitScope}=scope;
      const earlier=await tx.get(scoped('ec8aResults',unitScope));
      const prior=earlier.docs.some(d=>d.data().formType==='EC8A-Polling-Unit'&&d.data().status==='submitted');
      requireThat(!prior&&!(await tx.get(lock)).exists,'This polling unit already has a submitted result.','already-exists');
      const geography={};
      for(const key of ['state','lga','ward','pollingUnit','senatorialZone','federalConstituency']){
        geography[key]=clean(geo[key]||geo[key+'Name']||agent[key],250);
        geography[key+'Code']=scope[key+'Code']||geo[key+'Code']||'';
      }
      if(assignedCode)geography.inecCode=assignedCode;
      const createdAt=FieldValue.serverTimestamp();
      const record={
        ...scope,...geography,geography,...result,userId:uid,role:'polling_unit_agent',agentRole:'polling_unit_agent',
        formType:'EC8A-Polling-Unit',status:'submitted',createdAt,submissionHash:signature,
        fullName:clean(account?.fullName||agent.fullName),email:clean(agent.email||account?.email,320),
        electionName:clean(agent.electionName),candidateName:clean(agent.candidateName||agent.candidate?.name),
        evidenceId:photo?.id||'',scanId:photo?ref.id:'',sheetSerial:scan?.draft?.serial||'',
        initialPhotoCheck:preliminaryCheck(scan?.draft)
      };
      tx.create(lock,{resultId,createdAt});
      tx.create(resultRef,record);
      return {id:resultId,reportType:record.reportType,excess:result.verification.excessVotes};
    });
  }
  return {scanPhoto,submit};
}
module.exports={createService};
