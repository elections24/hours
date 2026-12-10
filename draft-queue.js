import {jobsFor,addJob,pack,seal,digest} from './evidence-store.js';
import {slots} from './evidence-types.js';
const enc=new TextEncoder();
export const isPending=job=>job.status==='Queued on device';
export const draftLabel=job=>!job?'':isPending(job)?'Saved as draft':job.status==='Submitted'?'Submitted':'Review local copy';
export function withQueueLock(id,work){
  return navigator.locks.request('eyes-evidence-'+id,{ifAvailable:true},lock=>{
    if(!lock)throw Error('Another tab is saving or sending evidence. Try again shortly.');
    return work();
  });
}
export async function sendPending(context,progress){
  return withQueueLock(context.id,async()=>{
    const queue=(await jobsFor(context.id)).filter(isPending).sort((a,b)=>a.time-b.time);
    if(!queue.length)return;
    if(!navigator.onLine)throw Error('Offline. Your drafts are saved on this device.');
    const {send}=await import('./evidence-sync.js');
    const options=slots(context.p.role);
    let firstError;
    for(const job of queue){
      const slot=options.find(s=>s.key===job.slot);
      try{await send(job,context.key,context.p,{...slot,template:job.template},progress);}
      catch(err){
        if(!navigator.onLine||err instanceof TypeError||err.name==='TimeoutError')throw err;
        firstError??=err;
      }
    }
    if(firstError)throw firstError;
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
    if((await jobsFor(context.id)).some(j=>j.slot===s.key))throw Error('This evidence category already has a saved item.');
    if(!original?.size)throw Error('Select a non-empty file.');
    let file=original;let type=file.type.toLowerCase();
    if(!type||type==='application/octet-stream')type=({mp4:'video/mp4',webm:'video/webm',mov:'video/quicktime',pdf:'application/pdf',jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png'})[file.name.split('.').pop().toLowerCase()]||'';
    const permitted=type.startsWith('video/')?(s.video||s.flexVideo):
      !s.video&&(type.startsWith('image/')||(s.pdf&&type==='application/pdf'));
    if(!permitted)throw Error('Select a file that matches the evidence category.');
    if(file.type!==type)file=new File([file],file.name,{type});
    if(type.startsWith('video/')&&file.size>(context.p.role==='lga'?104857600:50000000)){const {prepareAgentVideo}=await import('./evidence-video.js');file=await prepareAgentVideo(file,say);}
    else if(compact&&/^image\/(jpeg|png|webp)$/.test(type)){say('Preparing the smaller photo…');file=await smallerPhoto(file);}
    if(file.size>104857600)throw Error('Choose an evidence copy of 100 MiB or less.');
    say('Saving evidence on this device…');
    const id=crypto.randomUUID(),payload=await pack(file,context.key,id);
    const fileHash=s.type==='WARD_EC8B'&&!s.template?await digest(await file.arrayBuffer()):null;
    const meta=await seal(context.key,enc.encode(JSON.stringify({name:file.name,type:file.type,fileHash})),id+'/metadata');
    await addJob({id,owner:context.id,slot:s.key,template:s.template||false,meta,size:file.size,offset:0,time:Date.now(),status:'Queued on device',transferId:crypto.randomUUID()},payload);
  });
}
