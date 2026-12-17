'use strict';
const {createHash, timingSafeEqual} = require('node:crypto');

const roles = new Map([
  ['polling_unit_agent',4], ['ward_collation_agent',3], ['ward_collation',3],
  ['local_government_collation_agent',2], ['local_government_collation',2],
  ['lga_collation_agent',2], ['state_collation_agent',1], ['state_collation',1]
]);

class Rejection extends Error {
  constructor(status) { super('Media request refused'); this.status = status; }
}

function check(condition, status = 400) {
  if (!condition) throw new Rejection(status);
}

const digest = (text, algorithm = 'sha256') => createHash(algorithm).update(text).digest('hex');

function assignment(uid, account, agent, device) {
  check(account && agent && agent.uid === uid && (!account.uid || account.uid === uid), 403);
  check(account.active !== false && (account.status ?? 'active') === 'active', 403);
  check(agent.active === true && agent.status === 'active' && roles.has(agent.agentRole), 403);
  if (agent.agentRole === 'polling_unit_agent') {
    check(device?.uid === uid && device.status === 'active' && device.deviceId, 403);
  }
  const keys = ['stateCode','lgaCode','wardCode','pollingUnitCode'].slice(0,roles.get(agent.agentRole));
  const scope = {uid, role:agent.agentRole, candidateId:agent.candidateId, electionType:agent.electionType};
  for (const key of keys) {
    scope[key] = agent.geography?.[key] || agent.assignedScope?.[key] || agent[key];
  }
  check(Object.values(scope).every(value => typeof value === 'string' && value.length > 0),403);
  return scope;
}

function signRequest(input, scope, config, now) {
  check(typeof input.transferId === 'string' && /^[a-zA-Z0-9_-]{12,100}$/.test(input.transferId));
  check(Number.isSafeInteger(input.size) && input.size > 0 && input.size <= 104857600,413);
  check(input.type === 'video' || input.type === 'image');
  const id = 'eyes_' + digest(JSON.stringify([scope,input.transferId,input.size,input.type]));
  const fields = {
    allowed_formats: input.type === 'image' ? 'jpg,jpeg,png,webp,heic,heif,pdf' : 'mp4,webm,mov,3gp,m4v',
    overwrite:'false', public_id:id, timestamp:Math.floor(now / 1000), upload_preset:config.preset
  };
  const canonical = Object.keys(fields).sort().map(key => key+'='+fields[key]).join('&');
  const params = {...fields, api_key:config.key, signature:digest(canonical+config.secret)};
  return {params, record:{scope, size:input.size, type:input.type, expiresAt:new Date(now+3600000)}};
}

function verifyReceipt(input, ticket, scope, config, now) {
  check(ticket && ticket.expiresAt.toMillis() > now,403);
  check(Object.keys(scope).length === Object.keys(ticket.scope).length &&
    Object.keys(scope).every(key => scope[key] === ticket.scope[key]),403);
  check(input.type === ticket.type && typeof input.url === 'string');
  check(Number.isSafeInteger(input.version) && input.version > 0);
  check(typeof input.signature === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.signature));
  const canonical = 'public_id='+input.id+'&version='+input.version+config.secret;
  const expected = digest(canonical, input.signature.length === 40 ? 'sha1' : 'sha256');
  check(timingSafeEqual(Buffer.from(input.signature), Buffer.from(expected)),403);
  const prefix = 'https://res.cloudinary.com/'+config.cloud+'/'+input.type+'/upload/v'+input.version+'/'+input.id+'.';
  const extension = input.url.slice(prefix.length);
  const allowed = ticket.type === 'image' ? ['jpg','jpeg','png','webp','heic','heif','pdf'] : ['mp4','webm','mov','3gp','m4v'];
  check(input.url.startsWith(prefix) && allowed.includes(extension));
  return {url:input.url, type:ticket.type, ...scope};
}

module.exports = {Rejection, check, assignment, digest, signRequest, verifyReceipt};
