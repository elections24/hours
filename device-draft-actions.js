import {offerSetup,forgetSetup} from './device-assignment.js';
import {jobsFor} from './device-evidence-store.js';
import {slots} from './manual-evidence-types.js';
import {isPending,draftLabel,saveEvidence,uploadDraft,deviceContext,olderDrafts} from './device-draft-queue.js';

let context, records=[], running=false, serial=0, readVersion=0;
const header=document.querySelector('[data-drafts-header]');
const count=header.querySelector('output');
const refreshButton=header.querySelector('button');
const feedback=document.getElementById('draftFeedback');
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
    let anchor=button;
    if(button.hasAttribute('data-draft-submit')){
      let pair=button.parentElement;
      if(!pair.classList.contains('evidence-actions')){
        pair=document.createElement('div');
        pair.className='evidence-actions';
        button.before(pair);
        const secondary=document.createElement('button');
        secondary.type='button';
        secondary.className='btn secondary draft-save';
        secondary.textContent='Save as draft';
        pair.append(button,secondary);
      }
      const saveButton=pair.querySelector('.draft-save');
      if(!saveButton.dataset.bound){
        saveButton.addEventListener('click',()=>save(button));
        saveButton.dataset.bound='1';
      }
      saveButton.disabled=running||!!row;
      anchor=pair;
    }
    let badge=anchor.nextElementSibling;
    if(badge?.classList.contains('draft-state')){
      badge.textContent=draftLabel(row);
      badge.hidden=!row;
    }else if(row){
      badge=document.createElement('small');
      badge.className='draft-state';badge.setAttribute('aria-live','polite');
      badge.textContent=draftLabel(row);anchor.after(badge);
    }
  }
}
async function read(c){
  const n=++readVersion;
  const rows=await jobsFor(c.id);
  const legacy=await olderDrafts(c,rows);
  if(!live(c)||n!==readVersion)return;
  c.legacy=legacy;
  records=rows;c.ready=true;
  const total=rows.filter(isPending).length;
  count.textContent=total+' pending '+(total===1?'draft':'drafts');
  paintDrafts();
}
function inputFor(button){
  return (button.closest('form')||button.closest('.evidence-upload-card'))?.querySelector('input[type=file]');
}
async function uploadSaved(c,key){
  running=true;paintDrafts();
  try{
    if(!live(c))return;
    const result=await uploadDraft(c,key,msg=>{if(live(c))report(msg);});
    if(live(c))report(result==='Submitted'?'Submitted successfully.':'This category already has an online submission. Open Offline evidence to review your local copy.');
  }catch(e){if(live(c))report(errorText(e));}
  finally{running=false;if(live(c))await read(c).catch(e=>report(errorText(e)));}
}
async function save(control){
  const c=context;
  if(!live(c))return;
  if(running){report('Another draft is being saved or sent. Keep your file selected and try again shortly.');return;}
  const slot=slotOf(control.dataset.draftKey);
  if(!slot)return;
  if(control.matches(':disabled')){report('This upload is already submitted or in progress.');return;}
  if(records.some(row=>row.slot===slot.key))return;
  const input=inputFor(control),file=input?.files?.[0];
  if(!file){report('Choose a file to save as a draft.');return;}
  running=true;refreshButton.disabled=true;
  try{
    if(!live(c))return;
    const variant=control.dataset.draftVariant;
    const format=variant?{...slot,template:false,pdf:true,storageRoute:variant==='ward-storage'}:slot;
    await saveEvidence(c,format,file,false,msg=>{if(live(c))report(msg);});
    if(live(c)){if(input.files?.[0]===file){input.value='';input.dispatchEvent(new Event('change',{bubbles:true}));}await read(c);report('Saved as draft. When you’re online, tap '+(c.p.role==='pu'?'Submit':'the upload button')+' to send it.');}
  }catch(e){if(live(c))report(errorText(e));}
  finally{running=false;refreshButton.disabled=false;if(live(c))paintDrafts();}
}
function intercept(event,control){
  if(!control)return;
  const c=context;
  const stop=()=>{event.preventDefault();event.stopImmediatePropagation();};
  if(live(c)&&c.storageUnavailable&&navigator.onLine)return;
  if(!live(c)||!c.ready){
    stop();report('Checking the drafts saved for this assignment. Please try again in a moment.');return;
  }
  const key=control.dataset.draftKey;
  if(!slotOf(key))return;
  const row=records.find(item=>item.slot===key);
  if(running){stop();report('Please wait for the current file to finish.');return;}
  if(!navigator.onLine){
    stop();report(row?'You’re offline. Your draft is saved on this device.':'You’re offline. Tap Save as draft to keep this file on this device.');return;
  }
  if(!row&&control.dataset.receiptCheck){stop();report('The previous submission is still being checked. You can save this file as a draft.');return;}
  if(!row)return; // A fresh selection uses the dashboard's existing online upload.
  stop();
  if(!isPending(row)){report(draftLabel(row));return;}
  if(inputFor(control)?.files?.length){
    report('A draft is already saved here. Reopen this category to upload the saved file, or discard it in Offline evidence before choosing a replacement.');return;
  }
  uploadSaved(c,key);
}
document.addEventListener('click',e=>intercept(e,e.target.closest('button[data-draft-submit]')),true);
document.addEventListener('submit',e=>intercept(e,e.target.querySelector('[data-draft-submit]')),true);
function refresh(){
  const c=context;
  if(live(c))read(c).catch(e=>report(errorText(e)));
}
refreshButton.onclick=refresh;
for(const name of ['focus','online'])addEventListener(name,refresh);
addEventListener('drafts-changed',()=>{
  const c=context;if(live(c))read(c).catch(e=>report(errorText(e)));
});
export function resetDrafts(){
  forgetSetup();
  serial++;context=null;records=[];header.hidden=true;
  report('');
  document.querySelectorAll('.draft-state').forEach(el=>el.remove());
}
export async function startDrafts(profile,getUid){
  resetDrafts();
  const version=serial;currentUid=getUid;
  try{
    const c=await deviceContext(profile);
    if(version!==serial||getUid()!==profile.uid)return;
    c.isCurrent=()=>live(c);context=c;
    offerSetup(profile);
    if(new URLSearchParams(location.search).get('offline')==='1'){
      location.replace('device-evidence.html');return;
    }
    header.hidden=false;count.textContent='Checking drafts…';
    await read(c);
    if(!live(c))return;
    if(c.legacy?.length)report('Some older drafts need the original file. Choose each original again and tap Save as draft.');
    else if(records.some(isPending))report('Saved drafts are on this device. Open the evidence category to submit your saved file.');
    if(navigator.serviceWorker&&navigator.onLine)navigator.serviceWorker.register('./agent-evidence-sw.js').catch(()=>{if(live(c))report('Offline reopening is unavailable. Keep this dashboard open while saving drafts.');});
  }catch(e){if(version===serial){if(context)context.storageUnavailable=true;report('Unable to open drafts on this device. '+errorText(e));}}
}
