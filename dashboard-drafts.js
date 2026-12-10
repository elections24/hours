import {offerSetup,forgetSetup} from './setup-assignment.js';
import {digest,profiles,saveProfile,jobsFor,pinKey,seal,unseal,bytes} from './evidence-store.js';
import {identity,slots,levelName} from './evidence-types.js';
import {isPending,draftLabel,saveEvidence,sendPending} from './draft-queue.js';

let context, records=[], running=false, timer, serial=0, readVersion=0;
const header=document.querySelector('[data-drafts-header]');
const count=header.querySelector('output');
const refreshButton=header.querySelector('button');
const feedback=document.getElementById('draftFeedback');
const dialog=document.getElementById('draftUnlock');
let currentUid=()=>null;
const live=c=>c&&context===c&&currentUid()===c.p.uid;
const report=msg=>{feedback.textContent=msg;feedback.hidden=!msg;};
const slotOf=key=>context&&slots(context.p.role).find(s=>s.key===key);
const errorText=e=>e.name==='QuotaExceededError'?'Device storage is full. Free some space and save the file again.':e.message||'Unable to complete this action.';

export function paintDrafts(){
  if(!live(context))return;
  for(const button of document.querySelectorAll('[data-draft-key]')){
    const key=button.dataset.draftKey;
    const row=records.find(j=>j.slot===key);
    let badge=button.nextElementSibling;
    if(badge?.classList.contains('draft-state')){
      badge.textContent=draftLabel(row);
      badge.hidden=!row;
    }else if(row){
      badge=document.createElement('small');
      badge.className='draft-state';badge.setAttribute('role','status');
      badge.textContent=draftLabel(row);button.after(badge);
    }
  }
}
async function read(c){
  const n=++readVersion;
  const rows=await jobsFor(c.id);
  if(!live(c)||n!==readVersion)return;
  records=rows;
  const total=rows.filter(isPending).length;
  count.textContent=total+' pending '+(total===1?'draft':'drafts');
  paintDrafts();
}
function password(enrolling){
  const form=dialog.querySelector('form'),input=form.elements.passphrase;
  dialog.querySelector('h2').textContent=enrolling?'Protect your drafts':'Unlock your drafts';
  dialog.querySelector('p').textContent=enrolling?'Choose a passphrase to reopen drafts on this device.':'Enter the offline passphrase for this assignment.';
  input.minLength=enrolling?8:1;input.autocomplete=enrolling?'new-password':'current-password';input.value='';
  return new Promise(resolve=>{
    let secret;
    form.onsubmit=e=>{e.preventDefault();secret=input.value;dialog.close();};
    dialog.onclose=()=>{form.onsubmit=null;input.value='';resolve(secret);};
    dialog.showModal();input.focus();
  });
}
dialog.querySelector('[data-cancel]').onclick=()=>dialog.close();
async function unlock(c){
  if(c.key)return true;
  const profile=(await profiles()).find(p=>p.id===c.id);
  if(!live(c))return false;
  const secret=await password(!profile);
  if(!secret||!live(c))return false;
  const salt=profile?.salt||bytes(16),key=await pinKey(secret,salt);
  if(profile){
    try{await unseal(key,profile.encrypted,c.id);}
    catch{throw Error('That passphrase did not unlock your drafts. Try again.');}
  }else{
    const encrypted=await seal(key,new TextEncoder().encode(JSON.stringify(c.p)),c.id);
    if(!live(c))return false;
    await saveProfile({id:c.id,salt,encrypted,label:c.p.username+' · '+levelName[c.p.role]+' · '+c.p.electionType});
    navigator.storage?.persist?.().catch(()=>{});
  }
  if(!live(c))return false;
  c.key=key;return true;
}
function schedule(){
  clearTimeout(timer);
  if(live(context)&&context.key&&navigator.onLine&&records.some(isPending))
    timer=setTimeout(()=>sync(false),250);
}
async function sync(manual){
  const c=context;
  if(!live(c)||running)return;
  running=true;refreshButton.disabled=true;
  try{
    await read(c);
    if(!live(c))return;
    if(!records.some(isPending)){if(manual)report('Drafts are up to date.');return;}
    if(!navigator.onLine){report('Offline. Drafts are saved on this device.');return;}
    if(!c.key&&(!manual||!await unlock(c)))return;
    await sendPending(c,msg=>{if(live(c))report(msg);});
    if(live(c)){
      await read(c);
      report(records.some(r=>r.status.startsWith('Already submitted'))?'A category already has a submission. Open Offline evidence to review the local copy.':'Drafts are up to date.');
    }
  }catch(e){if(live(c))report(errorText(e));}
  finally{running=false;refreshButton.disabled=false;if(live(c))await read(c).catch(e=>report(errorText(e)));}
}
async function save(control){
  const c=context;
  if(!live(c))return;
  if(running){report('Another draft is being saved or sent. Keep your file selected and try again shortly.');return;}
  const slot=slotOf(control.dataset.draftKey);
  if(!slot)return;
  const container=control.closest('form')||control.closest('.evidence-upload-card');
  const file=container?.querySelector('input[type=file]')?.files?.[0];
  if(!file){report('Choose a file to save as a draft.');return;}
  running=true;refreshButton.disabled=true;
  try{
    if(!await unlock(c))return;
    await saveEvidence(c,slot,file,false,msg=>{if(live(c))report(msg);});
    if(live(c)){await read(c);report('Saved as draft');}
  }catch(e){if(live(c))report(errorText(e));}
  finally{running=false;refreshButton.disabled=false;if(live(c))schedule();}
}
function intercept(event,control){
  if(!control)return;
  if(!live(context)){
    event.preventDefault();event.stopImmediatePropagation();report('Waiting for your signed-in assignment.');return;
  }
  const slot=slotOf(control.dataset.draftKey);
  if(!slot)return;
  // Preserve the existing online video controls, including cancellation and progress.
  if(slot.video&&navigator.onLine&&!records.some(j=>j.slot===slot.key))return;
  event.preventDefault();event.stopImmediatePropagation();
  if(control.disabled||records.some(j=>j.slot===control.dataset.draftKey)){paintDrafts();return;}
  save(control);
}
document.addEventListener('submit',e=>{
  intercept(e,e.target.querySelector('[data-draft-submit]'));
},true);
document.addEventListener('click',e=>{
  const b=e.target.closest('button[data-draft-submit][type=button]');
  if(b)intercept(e,b);
},true);
refreshButton.onclick=()=>sync(true);
for(const event of ['focus','online'])addEventListener(event,()=>{
  const c=context;if(live(c))read(c).then(schedule).catch(e=>report(errorText(e)));
});
addEventListener('drafts-changed',()=>{
  const c=context;if(live(c))read(c).catch(e=>report(errorText(e)));
});
document.querySelectorAll('a[href="offline-evidence.html"]').forEach(link=>{
  link.addEventListener('click',()=>{if(live(context))offerSetup(context.p);});
});
export function resetDrafts(){
  forgetSetup();
  serial++;context=null;records=[];clearTimeout(timer);header.hidden=true;
  if(dialog.open)dialog.close();report('');
  document.querySelectorAll('.draft-state').forEach(el=>el.remove());
}
export async function startDrafts(profile,getUid){
  resetDrafts();
  const version=serial;currentUid=getUid;
  try{
    const id=await digest(identity(profile));
    if(version!==serial||getUid()!==profile.uid)return;
    const c={id,p:profile,key:null};context=c;
    if(new URLSearchParams(location.search).get('offline')==='1'){
      offerSetup(profile);location.replace('offline-evidence.html');return;
    }
    header.hidden=false;count.textContent='Checking drafts…';
    await read(c);
    if(!live(c))return;
    if(records.some(isPending))report('Saved drafts are on this device. Tap refresh to unlock and send them.');
    if(navigator.serviceWorker&&navigator.onLine)navigator.serviceWorker.register('./agent-evidence-sw.js').catch(()=>{if(live(c))report('Offline reopening is unavailable. Keep this dashboard open while saving drafts.');});
  }catch(e){if(version===serial)report(errorText(e));}
}
