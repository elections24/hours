"use strict";
const lgaRoles = ["local_government_collation_agent", "lga_collation_agent", "local_government_collation"];
const wardRoles = ["ward_collation_agent", "ward_collation"];
const scopeFields = ["stateCode", "lgaCode", "candidateId", "electionType"];

function field(profile, key) {
  if (key === "candidateId" || key === "electionType") return profile[key];
  return profile.geography?.[key] || profile.assignedScope?.[key] || profile[key];
}
function role(profile) {
  return String(profile.agentRole || profile.role || "").trim().toLowerCase().replace(/[ -]+/g, "_");
}
function matches(profile, keys, request) {
  return keys.every(k => typeof request[k] === "string" && request[k].trim() && field(profile,k) === request[k]);
}
function dialNumber(value) {
  if (typeof value !== "string" || value.length > 64) return "";
  const raw = value.trim();
  if (!/^[+]?[0-9 ().-]+$/.test(raw)) return "";
  let n = raw.replace(/[ ().-]/g, "").replace(/^00/, "+");
  if (/^0[789][0-9]{9}$/.test(n)) n = "+234" + n.slice(1);
  if (/^234[789][0-9]{9}$/.test(n)) n = "+" + n;
  return /^\+?[1-9][0-9]{6,14}$/.test(n) ? n : "";
}
async function registeredCallback(uid, id, read) {
  const [account, agent, request] = await read("users/"+uid, "electionAgents/"+uid, "wardBackupRequests/"+id);
  const assigned = agent || account;
  if (!account || !assigned || !request || account.active === false ||
      (account.status != null && account.status !== "active") ||
      assigned.active !== true || assigned.status !== "active" ||
      !lgaRoles.includes(role(assigned)) || !matches(assigned, scopeFields, request)) return null;
  const sender = request.agentUid;
  if (typeof sender !== "string" || !sender.trim() || sender.includes("/") || sender.length > 128) {
    return {status:"sender_unverified"};
  }
  const [registration, wardAssignment] = await read("users/"+sender, "electionAgents/"+sender);
  if (!registration) return {status:"registration_missing"};
  const ward = wardAssignment || registration;
  if ((registration.uid && registration.uid !== sender) || !wardRoles.includes(role(ward)) ||
      !matches(ward, [...scopeFields, "wardCode"], request)) return {status:"sender_unverified"};
  const phone = dialNumber(registration.phone);
  return phone ? {status:"ready", phone} : {status:"phone_missing"};
}
module.exports = {registeredCallback};
