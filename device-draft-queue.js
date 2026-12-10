import {jobsFor,addJob,checkpoint,pack,seal,digest,deviceKey} from './device-evidence-store.js';
import {slots,identity} from './manual-evidence-types.js';
const enc=new TextEncoder();
export const isPending=job=>job.status==='Queued on device';
export const draftLabel=job=>!job?'':isPending(job)?'Saved as draft':job.status==='Submitted'?'Submitted':'Review local copy';
export async function deviceContext(p){
  const legacyId=await digest(identity(p));
  const id='device:'+legacyId;
  return {id,legacyId,p};
}
export async function olderDrafts(context,rows){
  const legacy=await jobsFor(context.legacyId);
  return legacy.filter(j=>isPending(j)&&!rows.some(row=>row.slot===j.slot));
}
export function withQueueLock(id,work){
  return navigator.locks.request('eyes-evidence-'+id,{ifAvailable:true},lock=>{
    if(!lock)throw Error('Another tab is saving or sending evidence. Try again shortly.');
    return work();
  });
}
function paused(job){
  const when=new Date(job.retryAt).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
  const error=Error(job.retryReason+' Your pending drafts are saved on this device. Tap Upload file again after '+when+'.');
  error.code='field/waiting-to-retry';error.retryAt=job.retryAt;
  return error;
}
export async function uploadDraft(context,slotKey,progress){
  return withQueueLock(context.id,async()=>{
    if(context.isCurrent&&!context.isCurrent())throw Error('Sign in with the account that saved this evidence.');
    const job=(await jobsFor(context.id)).find(row=>row.slot===slotKey);
    if(!job)throw Error('There is no saved draft in this category.');
    if(!isPending(job))return job.status;
    if(!navigator.onLine)throw Error('You’re offline. Your draft is saved on this device.');
    if(job.retryAt>Date.now())throw paused(job);
    const slot=slots(context.p.role).find(row=>row.key===slotKey);
    if(!slot)throw Error('This evidence category is unavailable for the current assignment.');
    context.key??=await deviceKey(context.id);
    const {send}=await import('./device-evidence-sync.js');
    try{
      await send(job,context.key,context.p,{...slot,template:job.template,storageRoute:slot.storageRoute||job.storageRoute},progress);
    }catch(err){
      if(err.code!=='field/service-limit')throw err;
      job.limitAttempts=Math.min((job.limitAttempts||0)+1,8);
      const delay=Math.min(1800000,60000*2**(job.limitAttempts-1))+Math.floor(Math.random()*5000);
      job.retryAt=Date.now()+Math.max(delay,err.retryAfterMs||0);
      job.retryReason=err.message;
      await checkpoint(job);
      throw paused(job);
    }
    return (await jobsFor(context.id)).find(row=>row.id===job.id)?.status;
  });
}
async function smallerPhoto(f){
  const img=await createImageBitmap(f);
  try{
    const scale=Math.min(1,2200/Math.max(img.width,img.height)),c=document.createElement('canvas');
    c.width=Math.max(1,Math.round(img.width*scale));c.height=Math.max(1,Math.round(img.height*scale));
    const ctx=c.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,c.width,c.height);ctx.drawImage(img,0,0,c.width,c.height);
    const b=await new Promise(ok=>c.toBlob(ok,'image/jpeg',.85));
    return b&&b.size<f.size?new File([b],f.name.replace(/\.[^.]+$/,'')+'-copy.jpg',{type:'image/jpeg'}):f;
  }finally{img.close();}
}

export async function saveEvidence(context,s,original,compact,say){
  return withQueueLock(context.id,async()=>{
    if(context.isCurrent&&!context.isCurrent())throw Error('Sign in with the account that saved this evidence.');
    if((await jobsFor(context.id)).some(j=>j.slot===s.key))throw Error('This evidence category already has a saved item.');
    if(!original?.size)throw Error('Select a non-empty file.');
    let file=original;let type=file.type.toLowerCase();
    if(!type||type==='application/octet-stream')type=({mp4:'video/mp4',webm:'video/webm',mov:'video/quicktime',pdf:'application/pdf',jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png'})[file.name.split('.').pop().toLowerCase()]||'';
    const permitted=type.startsWith('video/')?(s.video||s.flexVideo):
      !s.video&&(type.startsWith('image/')||(s.pdf&&type==='application/pdf'));
    const office=s.office&&/\.(docx?|xlsx?|od[st]|csv)$/i.test(file.name);
    if(!permitted&&!office)throw Error('Select a file that matches the evidence category.');
    if(file.type!==type)file=new File([file],file.name,{type});
    if(type.startsWith('video/')&&file.size>(context.p.role==='lga'?104857600:50000000)){const {prepareAgentVideo}=await import('./evidence-video.js');file=await prepareAgentVideo(file,say);}
    else if(compact&&/^image\/(jpeg|png|webp)$/.test(type)){say('Preparing the smaller photo…');file=await smallerPhoto(file);}
    if(file.size>104857600)throw Error('Choose an evidence copy of 100 MiB or less.');
    context.key??=await deviceKey(context.id);
    say('Saving evidence on this device…');
    const id=crypto.randomUUID(),payload=await pack(file,context.key,id);
    const fileHash=s.type==='WARD_EC8B'&&!s.template?await digest(await file.arrayBuffer()):null;
    const meta=await seal(context.key,enc.encode(JSON.stringify({name:file.name,type:file.type,fileHash})),id+'/metadata');
    if(context.isCurrent&&!context.isCurrent())throw Error('Your session changed. Sign in again to save the file.');
    await addJob({id,owner:context.id,slot:s.key,template:s.template||false,storageRoute:!!s.storageRoute,meta,size:file.size,offset:0,time:Date.now(),status:'Queued on device',transferId:crypto.randomUUID()},payload);
  });
}
