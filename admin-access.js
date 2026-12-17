import {
  getMultiFactorResolver, multiFactor, sendEmailVerification, signInWithEmailAndPassword,
  signOut, TotpMultiFactorGenerator
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';

function getCode(message, secret = '') {
  return new Promise((resolve, reject) => {
    const dialog = document.createElement('dialog');
    dialog.style.cssText = 'box-sizing:border-box;width:min(420px,92vw);margin:auto;border:1px solid #cadcd4;border-radius:18px;color:#15352c;padding:24px';
    dialog.innerHTML = '<h2 id="verifyTitle">Administrator verification</h2><p></p><code></code>' +
      '<label for="totpCode">Authenticator code</label>' +
      '<input id="totpCode" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required>' +
      '<button type="button">Verify code</button><button type="button">Cancel</button>';
    dialog.setAttribute('aria-labelledby', 'verifyTitle');
    dialog.querySelector('p').textContent = message;
    const key = dialog.querySelector('code');
    key.style.cssText = 'display:block;overflow-wrap:anywhere;margin:14px 0;user-select:all';
    key.textContent = secret;
    const input = dialog.querySelector('input');
    const [verify, cancel] = dialog.querySelectorAll('button');
    cancel.style.cssText = 'background:#edf5f1;color:#135540;margin-top:10px';
    function finish() {
      if (!/^[0-9]{6}$/.test(input.value)) {
        input.setCustomValidity('Enter all six digits.');
        input.reportValidity();
        return;
      }
      resolve(input.value);
      dialog.close();
    }
    verify.onclick = finish;
    input.oninput = () => input.setCustomValidity('');
    input.onkeydown = event => { if (event.key === 'Enter') finish(); };
    cancel.onclick = () => dialog.close();
    dialog.onclose = () => {
      key.textContent = '';
      input.value = '';
      dialog.remove();
      reject(new Error('Verification cancelled.'));
    };
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
  });
}

export async function passwordLogin(auth, email, password) {
  try {
    return await signInWithEmailAndPassword(auth, email, password);
  } catch (error) {
    if (error.code !== 'auth/multi-factor-auth-required') throw error;
    const resolver = getMultiFactorResolver(auth, error);
    const factor = resolver.hints.find(hint => hint.factorId === TotpMultiFactorGenerator.FACTOR_ID);
    if (!factor) throw new Error('This account requires a supported authenticator.');
    const code = await getCode('Enter the current code from your authenticator app.');
    return resolver.resolveSignIn(TotpMultiFactorGenerator.assertionForSignIn(factor.uid, code));
  }
}

export async function verifiedAdminSession(user) {
  const token = await user.getIdTokenResult();
  return token.claims.email_verified === true &&
    token.claims.firebase?.sign_in_second_factor === TotpMultiFactorGenerator.FACTOR_ID;
}

// Called only after the server confirms this user has an active administrator profile.
export async function prepareAdmin(auth, user) {
  if (await verifiedAdminSession(user)) return '';
  try {
    if (!user.emailVerified) {
      await sendEmailVerification(user);
      return 'Open the verification email, then sign in again to set up your authenticator.';
    }
    const account = multiFactor(user);
    if (account.enrolledFactors.length) return 'Please sign in using your authenticator.';
    const secret = await TotpMultiFactorGenerator.generateSecret(await account.getSession());
    const code = await getCode('Add THE EYES in your authenticator using this private setup key. Keep the key on your device.', secret.secretKey);
    if (auth.currentUser !== user) throw new Error('Sign in again.');
    await account.enroll(TotpMultiFactorGenerator.assertionForEnrollment(secret, code), 'THE EYES');
    return 'Authenticator connected. Sign in again with your password and a fresh code.';
  } finally {
    if (auth.currentUser === user) await signOut(auth);
  }
}
