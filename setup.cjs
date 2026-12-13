'use strict';

const { spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline/promises');
const { stdin, stdout } = require('node:process');

const project = 'election-8e790';
const origin = 'https://elections24.github.io';
const page = origin + '/hours/polling-unit-registration.html';
const endpoint = 'https://us-central1-' + project + '.cloudfunctions.net/puRegistration';
const registration = {
  action: 'choices',
  list: 'registration',
  electionType: 'presidential',
  candidateName: 'PRESIDENT BOLA AHMED BOLA TINUBU'
};

function run(command, args, task) {
  const result = spawnSync(command, args, {
    cwd: __dirname,
    stdio: 'inherit'
  });
  if (result.error || result.status !== 0) {
    throw new Error(task + ' failed. Review the message above, correct the issue and run setup again.');
  }
}

function firebase(args, task) {
  if (spawnSync('firebase', ['--version'], {stdio: 'ignore'}).status === 0) {
    run('firebase', args, task);
  } else {
    run('npx', ['--yes', 'firebase-tools@15.39.0', ...args], task);
  }
}

async function request(options) {
  const response = await fetch(endpoint, {
    ...options,
    headers: {Origin: origin, ...options.headers},
    signal: AbortSignal.timeout(30000)
  });
  if (response.status === 404) throw new Error('puRegistration was not found in us-central1. Check the deployment for ' + project + '.');
  if (response.status === 403 || response.status === 401) {
    throw new Error('The registration service refused the public menu request. Check the invocation permissions for puRegistration.');
  }
  const allowed = response.headers.get('access-control-allow-origin');
  if (allowed !== '*' && allowed !== origin) {
    throw new Error('The service did not allow the GitHub Pages request. HTTP ' + response.status + '. Check puRegistration in Firebase Functions.');
  }
  return response;
}

async function check() {
  console.log('Checking the State or FCT menu for the GitHub page...');
  const preflight = await request({
    method: 'OPTIONS',
    headers: {'Access-Control-Request-Method':'POST', 'Access-Control-Request-Headers':'content-type'}
  });
  if (!preflight.ok || !/\bPOST\b/i.test(preflight.headers.get('access-control-allow-methods') || '') ||
      !/\bcontent-type\b/i.test(preflight.headers.get('access-control-allow-headers') || '')) {
    throw new Error('The registration service did not accept the browser request. Check the function deployment.');
  }
  const response = await request({
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({data:registration})
  });
  const body = await response.json();
  if (body.error?.status === 'FAILED_PRECONDITION') {
    throw new Error('Check Candidate Management. Exactly one active Presidential Election record must match the candidate. See SETUP.txt.');
  }
  const states = body.result?.items;
  if (!response.ok || !Array.isArray(states)) {
    throw new Error('The registration service returned ' + (body.error?.status || response.status) + '. Check the puRegistration logs in Firebase.');
  }
  if (!states.length) {
    throw new Error('Firebase returned no active states. Check Geographical Administration and the geographyStates collection.');
  }
  if (!states.every(row => typeof row?.name === 'string' && row.name.trim() && row.id)) {
    throw new Error('A state record is missing its name or ID. Check Geographical Administration.');
  }
  console.log('SUCCESS - Firebase returned ' + states.length + ' state or FCT records.');
  console.log('Refresh the page and select your state, LGA, ward and polling unit.');
  console.log(page);
}

async function main() {
  console.log('THE EYES   |   Polling unit registration');
  console.log('Firebase project ' + project + '   |   puRegistration   |   us-central1');
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Install Node.js 22 or 24 LTS, then run setup again.');
  if (process.argv.includes('--check')) return check();
  console.log('This installs the dependencies and deploys the registration function.');
  console.log('The project needs the Blaze billing plan. Firebase usage can incur charges.');
  console.log('Anyone with the link can register an active agent account for a listed polling unit.');
  const prompt = createInterface({input:stdin, output:stdout});
  let answer;
  try {
    answer = await prompt.question('Type YES to deploy, CHECK to test only, or press Enter to exit. ');
  } finally {
    prompt.close();
  }
  const choice = answer.trim().toUpperCase();
  if (choice === 'CHECK') return check();
  if (choice !== 'YES') return console.log('Setup cancelled.');

  console.log('Installing registration dependencies...');
  run('npm', ['ci', '--prefix', 'functions', '--no-audit', '--no-fund'], 'Installation');
  console.log('Deploying with your Cloud Shell account. Authorise access if prompted.');
  firebase(['deploy', '--only', 'functions:pu-registration', '--project', project], 'Deployment');
  console.log('Deployment completed.');
  await check();
}

main().catch(error => {
  console.error('\n' + error.message);
  if (error.name === 'TimeoutError' || error.cause) {
    console.error('Check your connection, then run setup again and choose CHECK.');
  }
  process.exitCode = 1;
});
