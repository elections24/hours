import { trustedApp, appCheckToken, authorizeFile, applyTicket, confirmFile } from './security.js';
import {firebaseConfig} from './settings.js';
import {recentSetup} from './device-assignment.js';
import {roles,depth,geoFields,identity,destination,record} from './manual-evidence-types.js';
import {CHUNK,checkpoint,finishJob,fileFor,seal,unseal,unpackChunk} from './device-evidence-store.js';
const project=firebaseConfig.projectId,database='projects/'+project+'/databases/(default)',root='https://firestore.googleapis.com/v1/'+database+'/documents';
const encoder=new TextEncoder(),decoder=new TextDecoder();
let login;
export async function signedIn(){
  if(!login)login=(async()=>{
    const [app,authSdk]=await Promise.all([import('https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js'),import('https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js')]);
    const target=app.getApps().length?app.getApp():await trustedApp(app.initializeApp);
    const auth=authSdk.getAuth(target);await auth.authStateReady();return auth;
  })().catch(e=>{login=null;throw e});
  const auth=await login;
  if(!auth.currentUser)throw Error('Sign in online with your agent account, then reopen Offline evidence in the same browser tab.');
  return auth;
}
function value(v){
  if(typeof v==='string')return {stringValue:v};
  if(typeof v==='number')return {integerValue:String(v)};
  if(typeof v==='boolean')return {booleanValue:v};
  return {mapValue:{fields:Object.fromEntries(Object.entries(v).map(([k,n])=>[k,value(n)]))}};
}
function readValue(v){
  if(v.mapValue)return fields(v.mapValue.fields);
  return v.stringValue??v.booleanValue??v.integerValue??null;
}
function fields(data={}){return Object.fromEntries(Object.entries(data).map(([k,v])=>[k,readValue(v)]));}
async function request(user,path,body,absent=false){
  if((await signedIn()).currentUser?.uid!==user.uid)throw Error('Sign in with the account that saved this evidence.');
  const response=await fetch(root+path,{method:body?'POST':'GET',cache:'no-store',headers:{'X-Firebase-AppCheck':await appCheckToken(),Authorization:'Bearer '+await user.getIdToken(),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(35000)});
  if(absent&&response.status===404)return null;
  if(response.status===429)throw serviceLimit(response,path);
  const data=await response.json();
  if(!response.ok&&data.error?.status==='RESOURCE_EXHAUSTED')throw serviceLimit(response,path);
  if(!response.ok)throw Error(data.error?.status==='PERMISSION_DENIED'?'Your account does not have permission for this evidence. It is still on the device.':data.error?.message||'The server could not confirm this request.');
  return data;
}
function serviceLimit(response,path){
  const stage=path==='media'?'file transfer':path===':commit'?'submission confirmation':path===':runQuery'?'receipt check':'agent verification';
  const service=path==='media'?'The file service':'Firestore';
  const error=Error(service+' has temporarily limited the '+stage+'.');
  const hint=response.headers.get('Retry-After');
  if(hint){
    const seconds=/^\d+$/.test(hint)?Number(hint):(Date.parse(hint)-Date.now())/1000;
    if(Number.isFinite(seconds)&&seconds>=0)error.retryAfterMs=seconds*1000;
  }
  error.code='field/service-limit';return error;
}
export async function assignmentForSetup(){
  const auth=await signedIn(),uid=auth.currentUser.uid;
  const recent=recentSetup(uid);
  const p=recent||(await verify()).p;
  if(auth.currentUser?.uid!==uid)throw Error('Your signed-in account changed. Open the dashboard for the agent who is setting up this phone.');
  return {p,stillSignedIn:()=>auth.currentUser?.uid===uid};
}
export async function verify(){
  const auth=await signedIn(),user=auth.currentUser;
  const uid=encodeURIComponent(user.uid);
  const account=await request(user,'/users/'+uid,null,true);
  const agent=await request(user,'/electionAgents/'+uid,null,true);
  const u=fields(account?.fields),a=fields(agent?.fields);
  if(!account&&!agent)throw Error('The agent registration could not be verified.');
  if([u,a].some(r=>r.active===false||r.status&&r.status!=='active'))throw Error('This agent account is inactive.');
  const role=roles[a.agentRole||a.role||u.agentRole||u.role];
  if(!role||role==='pu'&&!agent||a.uid&&a.uid!==user.uid)throw Error('This account has no verified field-agent assignment.');
  const src=role==='pu'?[a]:[a,u];
  function pick(...keys){
    for(const obj of src)for(const sub of [obj.geography,obj.assignedScope,obj])for(const k of keys){
      if(typeof sub?.[k]==='string'&&sub[k].trim())return sub[k].trim();
    }
    return '';
  }
  const p={uid:user.uid,role,electionType:pick('electionType'),candidateId:pick('candidateId')||a.candidate?.id||'',name:u.fullName||a.fullName||user.displayName||'',username:u.username||a.username||user.email||user.uid,email:user.email||'',electionName:pick('electionName'),candidateName:pick('candidateName'),geography:{}};
  for(const k of geoFields.slice(0,depth[role])){
    const label=k.slice(0,-4);p[k]=pick(k);p[label]=pick(label,label+'Name');p.geography[k]=p[k];p.geography[label]=p[label];
    if(!p[k])throw Error('Your registration is missing '+label+' assignment details.');
  }
  if(!p.electionType||!p.candidateId)throw Error('Your election or candidate assignment is missing.');
  if(role==='pu'){
    const binding=fields((await request(user,'/agentDeviceBindings/'+encodeURIComponent(user.uid),null,true))?.fields);
    if(binding.uid!==user.uid||binding.status!=='active'||!binding.deviceId||binding.deviceId!==localStorage.getItem('theEyesRegisteredDevice:'+user.uid))throw Error('Open the polling-unit dashboard online on your registered phone before using offline evidence.');
  }
  return {p,user};
}
async function prior(user,d){
  const filters=Object.entries({...d.scope,...d.match}).map(([k,v])=>({fieldFilter:{field:{fieldPath:k},op:'EQUAL',value:value(v)}}));
  const result=await request(user,':runQuery',{structuredQuery:{from:[{collectionId:d.table}],where:{compositeFilter:{op:'AND',filters}},limit:1}});
  return result.find(r=>r.document)?.document;
}
function mediaUrl(m,type){return typeof m?.secure_url==='string'&&m.secure_url.startsWith('https://res.cloudinary.com/hjdnytcb/'+type+'/upload/')&&m.resource_type===type&&m.public_id;}
async function transfer(j,meta,key,p,s,onProgress,user,ticket){
  const payload=await fileFor(j.id);
  if(!payload)throw Error('The saved evidence file is missing from this browser.');
  const type=meta.type.startsWith('video/')?'video':'image';
  while(j.offset<j.size){
    if((await signedIn()).currentUser?.uid!==user.uid)throw Error('The signed-in account changed.');
    const pos=j.offset,next=Math.min(pos+CHUNK,j.size);
    const part=await unpackChunk(payload,key,j.id,pos,j.size);
    const data=new FormData();data.append('file',new Blob([part],{type:meta.type}),meta.name);
    
    
    applyTicket(data, ticket);
    const headers=j.size>CHUNK?{'X-Unique-Upload-Id':j.transferId,'Content-Range':'bytes '+pos+'-'+(next-1)+'/'+j.size}:{};
    onProgress('Sending '+meta.name+' · '+Math.floor(100*pos/j.size)+'%');
    const response=await fetch('https://api.cloudinary.com/v1_1/hjdnytcb/'+type+'/upload',{method:'POST',headers,body:data,signal:AbortSignal.timeout(300000)});
    if(response.status===420||response.status===429)throw serviceLimit(response,'media');
    const result=await response.json();
    if(!response.ok){
      const message=result.error?.message||'The media service declined this transfer.';
      if(pos&&response.status===400&&/range|chunk|offset|expire|upload id/i.test(message)){
        j.offset=0;j.transferId=crypto.randomUUID();await checkpoint(j);
        throw Error('The media service expired this partial transfer. Tap Upload file to start it again.');
      }
      throw Error(message);
    }
    if(next===j.size){
      if(!mediaUrl(result,type))throw Error('Waiting for a valid receipt from the media service. Retry when connected.');
      // Seal the provider proof with the draft before requesting server confirmation.
      const proof = {public_id:result.public_id, secure_url:result.secure_url,
        resource_type:result.resource_type, signature:result.signature, version:result.version};
      const media={proof,cloudinaryUrl:result.secure_url,cloudinaryPublicId:result.public_id,cloudinaryResourceType:type,cloudinaryFormat:result.format||'',fileName:meta.name,fileType:meta.type,fileSize:j.size};
      j.media=await seal(key,encoder.encode(JSON.stringify(media)),j.id+'/media');
    }else if(result.done!==false)throw Error('The media service did not acknowledge this part. The evidence is still queued.');
    j.offset=next;await checkpoint(j);
  }
}
export async function send(j,key,owner,s,onProgress,batch={}){
  const recent=batch.verified;
  const {p,user}=recent&&Date.now()-recent.at<15000?recent:await verify();
  if(identity(p)!==identity(owner))throw Error('This evidence belongs to a different agent or assignment. Sign in with the original account.');
  const meta=JSON.parse(decoder.decode(await unseal(key,j.meta,j.id+'/metadata')));
  if(s.storageRoute&&p.role==='ward'){
    const {getStorage,ref,uploadBytesResumable}=await import('https://www.gstatic.com/firebasejs/10.12.2/firebase-storage.js');
    const storage=getStorage((await signedIn()).app);
    const path=['wardEvidence',p.wardCode,p.electionType,user.uid,s.group,s.action,j.id].map(encodeURIComponent).join('/');
    const encrypted=await fileFor(j.id),parts=[];
    for(let pos=0;pos<j.size;pos+=CHUNK)parts.push(await unpackChunk(encrypted,key,j.id,pos,j.size));
    const customMetadata={wardCode:p.wardCode,electionType:p.electionType,uploadedBy:user.uid,outcome:s.group,kind:s.action,originalFileName:meta.name};
    if((await signedIn()).currentUser?.uid!==user.uid)throw Error('Sign in with the account that saved this evidence.');
    const task=uploadBytesResumable(ref(storage,path),new Blob(parts),{contentType:meta.type||'application/octet-stream',customMetadata});
    task.on('state_changed',progress=>onProgress('Uploading '+Math.floor(100*progress.bytesTransferred/progress.totalBytes)+'%…'));
    await task;
    await finishJob(j);
    return;
  }
  const d=await destination(p,s,meta.fileHash);
  const lookup=await prior(user,d);
  const getMedia=async()=>JSON.parse(decoder.decode(await unseal(key,j.media,j.id+'/media')));
  if(lookup){
    const old=fields(lookup.fields),url=old.media?.cloudinaryUrl||old.cloudinaryUrl;
    if(j.media&&lookup.name.endsWith('/'+d.id)&&url===(await getMedia()).cloudinaryUrl){await finishJob(j);return;}
    j.status='Already submitted online · review local copy';await checkpoint(j);return;
  }
  // Re-send locally retained legacy evidence only after checking the original server receipt.
  if (j.media && !(await getMedia()).cloudinaryPublicId?.startsWith('eyes_')) {
    j.media = null;
    j.offset = 0;
    j.transferId = crypto.randomUUID();
    await checkpoint(j);
  }
  if (!j.transferId) {
    j.transferId = crypto.randomUUID();
    await checkpoint(j);
  }
  if (!j.media || (await getMedia()).proof) {
    const ticket = await authorizeFile({type:meta.type,size:j.size}, j.transferId);
    if (!j.media) await transfer(j,meta,key,p,s,onProgress,user,ticket);
    const pending = await getMedia();
    await confirmFile(ticket, pending.proof);
    delete pending.proof;
    j.media = await seal(key,encoder.encode(JSON.stringify(pending)),j.id+'/media');
    await checkpoint(j);
  }
  const verifiedAt=Date.now(),current=await verify();
  if(identity(current.p)!==identity(owner))throw Error('The assignment changed during transfer. Your evidence is still queued.');
  onProgress('Confirming the submission…');
  const media=await getMedia(),body=record(p,s,d,media,null);
  const timestamps=Object.keys(body).filter(k=>k==='createdAt'||k==='updatedAt');
  for(const k of timestamps)delete body[k];
  const write={update:{name:database+'/documents/'+d.table+'/'+d.id,fields:Object.fromEntries(Object.entries(body).map(([k,v])=>[k,value(v)]))},currentDocument:{exists:false},updateTransforms:timestamps.map(fieldPath=>({fieldPath,setToServerValue:'REQUEST_TIME'}))};
  const result=await request(user,':commit',{writes:[write]});
  if(!result.commitTime||!result.writeResults?.[0]?.updateTime)throw Error('The server receipt could not be confirmed. Tap Upload file again to check it.');
  await finishJob(j);
  batch.verified={...current,at:verifiedAt};
}
