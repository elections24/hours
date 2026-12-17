'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const file = name=>fs.readFileSync(__dirname+'/../website/public/'+name,'utf8');
const code=file('admin-access.js');
const helpers=code.slice(code.indexOf('export async function passwordLogin')).replaceAll('export async','async');
function session(claims) {
  const user={emailVerified:claims.email_verified, getIdTokenResult:async()=>({claims})};
  const auth={currentUser:user};
  const state={
    auth,user,TotpMultiFactorGenerator:{FACTOR_ID:'totp',assertionForSignIn:(uid,code)=>({uid,code})},
    signOut:async a=>{a.currentUser=null;},
    sendEmailVerification:async()=>{state.emailSent=true;},
    getCode:async()=>'123456',
    signInWithEmailAndPassword:async()=>{throw {code:'auth/multi-factor-auth-required'};},
    getMultiFactorResolver:()=>({hints:[{uid:'chosen',factorId:'totp'}],resolveSignIn:async a=>a})
  };
  vm.runInNewContext(helpers,state);
  return state;
}
for (const [name,email,factor,valid] of [['no factor',true,undefined,false],['no verified email',false,'totp',false],['wrong factor',true,'phone',false],['valid',true,'totp',true]]) {
  test('Administrator session • '+name,async()=>{
    const s=session({email_verified:email,firebase:{sign_in_second_factor:factor}});
    assert.equal(await s.verifiedAdminSession(s.user),valid);
  });
}
test('Email verification closes the first-factor session',async()=>{
  const s=session({email_verified:false});
  await s.prepareAdmin(s.auth,s.user);
  assert.ok(s.emailSent);
  assert.equal(s.auth.currentUser,null);
});
test('Authenticator challenge uses the assigned TOTP factor',async()=>{
  const s=session({});
  const result=await s.passwordLogin(s.auth,'officer@example.invalid','fixture');
  assert.equal(result.uid,'chosen');
  assert.equal(result.code,'123456');
});
test('Enrollment ends with a fresh sign-in',async()=>{
  const s=session({email_verified:true});
  let enrolled=false;
  s.multiFactor=()=>({enrolledFactors:[],getSession:async()=>({}),enroll:async()=>{enrolled=true;}});
  s.TotpMultiFactorGenerator.generateSecret=async()=>({secretKey:'local-fixture'});
  s.TotpMultiFactorGenerator.assertionForEnrollment=()=>({});
  await s.prepareAdmin(s.auth,s.user);
  assert.equal(enrolled,true);
  assert.equal(s.auth.currentUser,null);
});
for (const name of ['device-evidence-sync.js','polling-unit-agent-dashboard.html','ward-collation-dashboard.html','local-government-collation-dashboard.html','state-collation-dashboard.html']){
  test('Receipt retry avoids sending media twice • '+name,async()=>{
    const target=file(name);
    const start=target.indexOf('  // Re-send locally retained legacy evidence');
    const end=target.indexOf('\n  }',target.indexOf('delete pending.proof;',start))+4;
    assert.ok(end>start&&start>0);
    let attempts=0,uploads=0;
    const j={transferId:'fixture',size:52};
    const state={j,meta:{type:'image/jpeg'},key:{},user:{},s:{},p:{},onProgress:()=>{},
      encoder:new TextEncoder(),seal:async(k,bytes)=>JSON.parse(new TextDecoder().decode(bytes)),
      checkpoint:async()=>{},getMedia:async()=>structuredClone(j.media),
      authorizeFile:async()=>({}),transfer:async()=>{
        uploads++;
        j.media={proof:{signature:'simulated'},cloudinaryPublicId:'eyes_test'};
      },confirmFile:async()=>{
        if(++attempts===1)throw Error('Connection interrupted');
      }};
    const retry=vm.runInNewContext('(async()=>{'+target.slice(start,end)+'})',state);
    await assert.rejects(retry,/Connection interrupted/);
    assert.ok(j.media.proof);
    await retry();
    assert.equal(attempts,2);
    assert.equal(uploads,1);
    assert.equal(j.media.proof,undefined);
  });
}
