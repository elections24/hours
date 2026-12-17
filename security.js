import { firebaseConfig, appCheckKey } from './settings.js';

let defaultCheck;
let sdk;
export async function trustedApp(initialize, name) {
  if (!appCheckKey || !firebaseConfig.appId) {
    const status = document.createElement('p');
    status.setAttribute('role', 'alert');
    status.style.cssText = 'position:fixed;inset:0 0 auto;z-index:99999;background:#fff4de;color:#623509;padding:18px;margin:0;text-align:center';
    status.textContent = 'Test build • Set the Firebase web app and App Check site key before signing in.';
    document.body.prepend(status);
    throw new Error('Missing test project settings.');
  }
  sdk ??= await import('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-check.js');
  const app = initialize(firebaseConfig, name);
  const check = sdk.initializeAppCheck(app, {
    provider: new sdk.ReCaptchaEnterpriseProvider(appCheckKey),
    isTokenAutoRefreshEnabled: true
  });
  if (!name) defaultCheck = check;
  return app;
}

export async function appCheckToken() {
  if (!defaultCheck) throw new Error('Sign in online to confirm this upload.');
  return (await sdk.getToken(defaultCheck)).token;
}

async function requestMedia(action, fields) {
  const { getAuth } = await import('https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js');
  const auth = getAuth();
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in again to send this file.');
  const response = await fetch('/_eyes/media', {
    method: 'POST',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(30000),
    headers: {
      'Content-Type': 'application/json',
      'X-Firebase-AppCheck': await appCheckToken(),
      Authorization: 'Bearer ' + await user.getIdToken()
    },
    body: JSON.stringify({action, ...fields})
  });
  if (user !== auth.currentUser) throw new Error('Your account changed. Reopen the dashboard.');
  if (response.status === 429) throw new Error('Upload limit reached. Please retry in one minute.');
  if (!response.ok) throw new Error('The file could not be verified. Sign in again and retry.');
  return response.json();
}

export async function authorizeFile(file, transferId = crypto.randomUUID()) {
  const type = file.type.startsWith('video/') ? 'video' : 'image';
  return requestMedia('sign', {type, size:file.size, transferId});
}

export function applyTicket(body, ticket) {
  const file = body.get('file');
  for (const key of Array.from(body.keys())) body.delete(key);
  body.append('file', file);
  for (const [key, value] of Object.entries(ticket.params)) body.append(key, value);
}

export async function confirmFile(ticket, response) {
  if (!response || response.public_id !== ticket.params.public_id) {
    throw new Error('The file receipt does not match the upload.');
  }
  const confirmed = await requestMedia('confirm', {
    id: response.public_id, url: response.secure_url, version: response.version,
    signature: response.signature, type: response.resource_type, format: response.format
  });
  if (confirmed.url !== response.secure_url) throw new Error('Could not confirm the file receipt.');
}
