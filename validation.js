'use strict';

const { createHash } = require('node:crypto');
const { HttpsError } = require('firebase-functions/v2/https');
const parties = ["A","AA","AAC","ADC","ADP","APC","APGA","APM","APP","BP","LP","NNPP","NRM","PDP","PRP","SDP","YPP","ZLP"];
const fields = ['voters','accreditedVoters','ballotPapersIssued','unusedBallotPapers','spoiltBallotPapers','rejectedBallots'];
const geography = ['stateCode','lgaCode','wardCode','pollingUnitCode'];
const digest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const count = n => Number.isSafeInteger(n) && n >= 0 && n <= 9999999;
const clean = (s, limit = 160) => typeof s === 'string' ? s.trim().slice(0,limit) : '';
function requireThat(condition, message, status='invalid-argument') {
  if (!condition) throw new HttpsError(status,message);
}
function unitCode(value) {
  const m = clean(value).match(/^(?:INEC_)?0?(\d{2})[\/_-](\d{2})[\/_-](\d{2})[\/_-](\d{3})$/);
  return m ? m.slice(1).join('/') : '';
}
function scopeFor(uid, agent, account, binding, deviceId) {
  requireThat(agent?.uid === uid && agent.agentRole === 'polling_unit_agent' &&
    agent.active === true && agent.status === 'active' && account?.active !== false &&
    !['inactive','disabled','suspended'].includes(account?.status) &&
    binding?.uid === uid && binding.status === 'active' && /^[a-f\d-]{32,36}$/i.test(binding.deviceId) &&
    (deviceId === undefined || binding.deviceId === deviceId),
    'An active polling unit assignment and registered phone are required.','permission-denied');
  const scope = {agentUid:uid, electionType:agent.electionType, candidateId:agent.candidateId};
  for (const k of geography) scope[k] = agent.geography?.[k];
  requireThat(Object.entries(scope).every(([key,s]) => {
    if(typeof s !== 'string' || !s.trim() || s==='.' || s==='..')return false;
    if(!s.includes('/'))return true;
    if(key==='pollingUnitCode')return !!unitCode(s);
    if(key==='wardCode')return /^\d\d\/\d\d\/\d\d$/.test(s);
    return key==='lgaCode' && /^\d\d\/\d\d$/.test(s);
  }),
    'Incomplete polling unit assignment.','failed-precondition');
  return scope;
}
function matches(scope, row) {
  return Object.entries(scope).every(([key,value]) => row?.[key] === value);
}
function validateEvidence(scope, row) {
  requireThat(matches(scope,row) && row.agentRole === 'polling_unit_agent' &&
    row.status === 'uploaded' && row.evidenceType === 'successful_ec8a_photo' &&
    row.reportType === 'successful_election', 'This photo is outside your assignment.','permission-denied');
  const url = row.cloudinaryUrl;
  const match = typeof url === 'string' &&
    url.match(/^https:\/\/res\.cloudinary\.com\/hjdnytcb\/image\/upload\/(?:v\d+\/)?([A-Za-z0-9_/-]+)\.(?:jpg|jpeg|png|webp|heic|heif)$/i);
  requireThat(match && match[1] === row.cloudinaryPublicId && !match[1].includes('//'),
    'This photo cannot be opened safely. Use the original image for manual entry.','failed-precondition');
  return url;
}
function normalizeScan(raw) {
  requireThat(raw && raw.isEc8a === true && raw.votes && typeof raw.votes === 'object',
    'Unable to read this sheet.','failed-precondition');
  const draft = {};
  for (const k of [...fields,'totalValidVotes','totalUsedBallotPapers']) draft[k] = count(raw[k]) ? raw[k] : null;
  draft.votes = Object.fromEntries(parties.map(k => [k,count(raw.votes[k]) ? raw.votes[k] : null]));
  draft.electionType = clean(raw.electionType,40);
  draft.unitCode = unitCode(raw.unitCode);
  draft.serial = clean(raw.serial,50);
  draft.officer = clean(raw.officer);
  draft.date = /^\d{4}-\d\d-\d\d$/.test(raw.date) ? raw.date : '';
  return draft;
}
// Record the preliminary arithmetic even when the agent leaves before review.
// A partial reading must never appear as a zero or as a confirmed report.
function preliminaryCheck(draft) {
  if (!draft) return null;
  const scores = parties.map(party => draft.votes[party]);
  const partySum = scores.every(count) ? scores.reduce((sum, n) => sum + n, 0) : null;
  const valid = partySum ?? draft.totalValidVotes;
  const cast = valid !== null && count(draft.rejectedBallots) ? valid + draft.rejectedBallots : null;
  const excess = cast !== null && count(draft.accreditedVoters)
    ? Math.max(0, cast - draft.accreditedVoters) : null;
  return {
    partySum, cast, excess,
    totalsDisagree: partySum !== null && count(draft.totalValidVotes) && partySum !== draft.totalValidVotes
  };
}
function numberToWords(value){
  const n=Math.max(0,Math.floor(Number(value)||0));
  if(n===0)return "ZERO";
  const ones=["","One","Two","Three","Four","Five","Six","Seven","Eight","Nine","Ten","Eleven","Twelve","Thirteen","Fourteen","Fifteen","Sixteen","Seventeen","Eighteen","Nineteen"];
  const tens=["","","Twenty","Thirty","Forty","Fifty","Sixty","Seventy","Eighty","Ninety"];
  function under1000(x){
    let out="";
    if(x>=100){out+=ones[Math.floor(x/100)]+" Hundred";x%=100;if(x)out+=" ";}
    if(x>=20){out+=tens[Math.floor(x/10)];x%=10;if(x)out+="-"+ones[x];}
    else if(x>0)out+=ones[x];
    return out;
  }
  const chunks=[];
  const units=["","Thousand","Million","Billion"];
  let i=0,x=n;
  while(x>0&&i<units.length){const part=x%1000;if(part)chunks.unshift(under1000(part)+(units[i]?" "+units[i]:""));x=Math.floor(x/1000);i++}
  return chunks.join(" ").toUpperCase();
}
function assess(input, scan, scope, assignedCode) {
  const a = input?.accounting;
  requireThat(input?.confirmed === true && fields.every(k => count(a?.[k])),
    'Check every ballot field and confirm your entries.');
  const rows = input.parties;
  requireThat(Array.isArray(rows) && rows.length === parties.length &&
    rows.every((r,i) => r?.party === parties[i] && count(r.votes)), 'Enter every party score, including zeros.');
  const valid = rows.reduce((s,r) => s+r.votes,0);
  const cast = valid + a.rejectedBallots;
  const used = cast + a.spoiltBallotPapers;
  const excess = Math.max(0,cast-a.accreditedVoters);
  requireThat(a.accreditedVoters <= a.voters && used + a.unusedBallotPapers === a.ballotPapersIssued,
    'Check the accredited and registered figures and reconcile issued, unused, spoilt and cast ballots.');
  const reasons = [];
  if (scan) {
    requireThat(!scan.electionType || scan.electionType==='unknown' || scan.electionType===scope.electionType,
      'This sheet is for another election.','failed-precondition');
    requireThat(!assignedCode || !scan.unitCode || scan.unitCode===assignedCode,
      'The sheet and assigned polling unit codes differ.','failed-precondition');
    for (const k of fields) if (scan[k] != null && scan[k]!==a[k]) reasons.push(k);
    for (const r of rows) if (scan.votes[r.party]!=null && scan.votes[r.party]!==r.votes) reasons.push(r.party);
    if (scan.totalValidVotes!=null && valid!==scan.totalValidVotes) reasons.push('totalValidVotes');
    if (scan.totalUsedBallotPapers!=null && used!==scan.totalUsedBallotPapers) reasons.push('totalUsedBallotPapers');
  }
  const note = clean(input.reason,500);
  requireThat(!reasons.length || note.length>=5, 'Explain the differences from the scanned figures.');
  const cert = input.certification;
  requireThat(clean(cert?.presidingOfficerName) && clean(cert.signatureConfirmation) &&
    /^\d{4}-\d{2}-\d{2}$/.test(cert.formDate) && Number.isFinite(Date.parse(cert.formDate)) &&
    new Date(cert.formDate).toISOString().slice(0,10)===cert.formDate,'Complete the officer, confirmation and date fields.');
  const ballotAccounting = Object.fromEntries(fields.map(k=>[k,a[k]]));
  // Existing THE EYES consumers use totalUsedBallotPapers for cast ballots.
  // Keep the printed EC8A line 8, including spoilt papers, separately.
  Object.assign(ballotAccounting,{totalValidVotes:valid,totalUsedBallotPapers:cast,totalVotesCast:cast,ec8aLine8:used,excessVotes:excess});
  return {
    reportType:excess ? 'over_voting' : 'successful_election',
    reportStatus:excess ? 'Potential over-voting · ward review required' : 'Successful Election',
    ballotAccounting,
    partyResults:rows.map(r=>({party:r.party,votes:r.votes,pollingAgentName:clean(r.pollingAgentName),votesInWords:numberToWords(r.votes)})),
    verification:{status:excess?'pending_ward_review':'agent_confirmed',excessVotes:excess,changedFields:reasons,reason:note,
      locationChecked:!!(scan?.unitCode && assignedCode),source:scan?'photo_assisted':'manual'},
    details:excess ? 'Potential over-voting. '+cast+' votes cast, '+a.accreditedVoters+' accredited, '+excess+' excess. Review the original EC8A.' : '',
    certification:{presidingOfficerName:clean(cert.presidingOfficerName),signatureConfirmation:clean(cert.signatureConfirmation),formDate:cert.formDate}
  };
}
module.exports = {parties,fields,count,unitCode,clean,requireThat,scopeFor,matches,validateEvidence,normalizeScan,preliminaryCheck,assess,digest};
