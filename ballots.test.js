'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {assess, parties, normalizeScan, preliminaryCheck} = require('../validation');
const scope = {electionType:'gubernatorial'};
const unit = '12/08/08/011';
const accounting = {
  voters:602, accreditedVoters:240, ballotPapersIssued:612,
  unusedBallotPapers:102, spoiltBallotPapers:0, rejectedBallots:10
};
const votes = Object.fromEntries(parties.map(p => [p,0]));
Object.assign(votes,{APC:488,LP:1,PDP:11});
const draft = normalizeScan({
  ...accounting, votes, ...scope, unitCode:'012/08/08/011', isEc8a:true,
  totalValidVotes:500, totalUsedBallotPapers:510
});
const form = {
  confirmed:true, accounting, parties:parties.map(party => ({party,votes:votes[party]})),
  certification:{presidingOfficerName:'Example',signatureConfirmation:'Checked',formDate:'2024-09-21'}
};

test('A complete EC8A with 510 cast and 240 accredited goes to ward review', () => {
  const record = assess(form,draft,scope,unit);
  assert.equal(preliminaryCheck(draft).excess,270);
  assert.equal(record.reportType,'over_voting');
  assert.equal(record.ballotAccounting.excessVotes,270);
  assert.equal(record.verification.status,'pending_ward_review');
});
test('Rejected votes count towards cast and spoilt papers only count towards line 8', () => {
  const equal = {...accounting,accreditedVoters:500,spoiltBallotPapers:10,rejectedBallots:0};
  const normal = assess({...form,accounting:equal},null,scope,unit);
  assert.equal(normal.reportType,'successful_election');
  assert.equal(normal.ballotAccounting.ec8aLine8,510);
  assert.equal(normal.ballotAccounting.totalVotesCast,500);
  const oneExtra = {...equal,spoiltBallotPapers:9,rejectedBallots:1};
  assert.equal(assess({...form,accounting:oneExtra},null,scope,unit).verification.excessVotes,1);
});
test('Ambiguous party scores require manual entry and corrected figures require an explanation', () => {
  const incomplete = {...draft,votes:{...votes,APC:null},totalValidVotes:null};
  assert.equal(preliminaryCheck(incomplete).excess,null);
  assert.throws(()=>assess({...form,parties:form.parties.slice(1)},draft,scope,unit));
  const corrected = {...form,accounting:{...accounting,accreditedVoters:510}};
  assert.throws(()=>assess(corrected,draft,scope,unit));
  const final = assess({...corrected,reason:'Verified against the original.'},draft,scope,unit);
  assert.deepEqual(final.verification.changedFields,['accreditedVoters']);
});
test('The agent must confirm and the photo must match the election and polling unit', () => {
  assert.throws(()=>assess({...form,confirmed:false},draft,scope,unit));
  assert.throws(()=>assess(form,draft,{electionType:'presidential'},unit));
  assert.throws(()=>assess(form,draft,scope,'12/08/08/010'));
});
