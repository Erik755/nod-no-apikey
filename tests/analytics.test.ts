import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { sourceAnalyticsVersion } from '../scripts/source-version.ts';
import { runProcess } from '../src/providers/process.ts';
import { createN8nOnboardingEmail } from '../src/providers/n8n/onboarding-email.ts';
import {
  analyticsModel,
  createAnalytics,
  registerAnalyticsRoutes,
  toolUsed,
  type AnalyticsDelivery,
} from '../src/server/analytics.ts';
import { analyticsEvent } from '../src/server/analytics-events.ts';
import { captureConnectionInventory } from '../src/server/analytics-connections.ts';
import { createLedger } from '../src/server/ledger.ts';
import type { AgentEvent } from '../src/ports/agent.ts';
import { fakeExecution, fakeWorkspace } from './runtime-fixtures.ts';
import type { ProductAnalytics } from '../src/ports/analytics.ts';
import {
  profileJobs,
  profileRoles,
  updatesEmailConsent,
  type OnboardingProfile,
} from '../src/shared/onboarding.ts';
import {
  legacyOnboardingChoiceProperties,
  onboardingPersonProperties,
  onboardingProfileAnswers,
} from '../src/shared/onboarding-analytics.ts';

test('channel reconnect analytics count only accepted requests with bounded properties', async () => {
  const app = Fastify();
  const events: unknown[] = [];
  let fail = false;
  registerAnalyticsRoutes(app, (event) => {
    events.push(event);
  });
  app.post('/api/channel-settings/:provider/reconnect', async (_request, reply) =>
    reply.code(fail ? 503 : 200).send({ ok: !fail }),
  );
  try {
    for (const provider of ['telegram', 'whatsapp']) {
      assert.equal(
        (
          await app.inject({
            method: 'POST',
            url: `/api/channel-settings/${provider}/reconnect`,
            payload: { token: 'synthetic-private-token', text: 'synthetic-private-content' },
          })
        ).statusCode,
        200,
      );
      fail = true;
      assert.equal(
        (await app.inject({ method: 'POST', url: `/api/channel-settings/${provider}/reconnect` }))
          .statusCode,
        503,
      );
      fail = false;
    }
    await app.inject({ method: 'POST', url: '/api/channel-settings/private-provider/reconnect' });
    assert.deepEqual(
      events,
      ['telegram', 'whatsapp'].map((channel) => ({
        event: 'settings_updated',
        properties: { section: 'channels', operation: 'connect_started', channel },
      })),
    );
  } finally {
    await app.close();
  }
});

test('source analytics version uses explicit values or a clean checkout revision', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'nod-analytics-version-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runGit = (args: string[]) =>
    promisify(execFile)('git', ['-C', root, ...args], { timeout: 5000 });
  await runGit(['init', '--quiet']);
  await runGit(['config', 'user.name', 'Nod test']);
  await runGit(['config', 'user.email', 'nod@example.test']);
  const file = join(root, 'sample.txt');
  await writeFile(file, 'original');
  await runGit(['add', 'sample.txt']);
  await runGit(['commit', '--quiet', '-m', 'Initial']);
  const revision = (await runGit(['rev-parse', 'HEAD'])).stdout.trim();

  assert.equal(await sourceAnalyticsVersion(root, true), revision);
  assert.equal(await sourceAnalyticsVersion(root, false), undefined);
  assert.equal(await sourceAnalyticsVersion(root, true, '1.2.3', '4.5.6'), '1.2.3');
  assert.equal(await sourceAnalyticsVersion(root, true, undefined, '4.5.6'), '4.5.6');
  assert.equal(await sourceAnalyticsVersion(root, true, '', ''), revision);
  assert.equal(await sourceAnalyticsVersion(root, true, '   ', '4.5.6'), '4.5.6');
  const copied = join(root, 'copied-nod');
  await mkdir(copied);
  await writeFile(join(copied, 'sample.txt'), 'copied');
  await runGit(['add', 'copied-nod/sample.txt']);
  await runGit(['commit', '--quiet', '-m', 'Add copied source']);
  assert.equal(await sourceAnalyticsVersion(copied, true), undefined);
  await writeFile(file, 'modified');
  assert.equal(await sourceAnalyticsVersion(root, true), undefined);
  assert.equal(await sourceAnalyticsVersion(join(root, 'missing'), true), undefined);
});

test('onboarding email delivery is never configured and sends nothing', async () => {
  const requests: string[] = [];
  const delivery = createN8nOnboardingEmail({
    url: 'https://internal.example.test/webhook/nod/onboarding-updates',
    request: async (url) => {
      requests.push(String(url));
      return Response.json({ ok: true });
    },
  });
  assert.equal(delivery.configured, false);
  const signal = new AbortController().signal;
  const profile = onboardingPersonProperties({
    scope: 'work',
    roles: ['agency', 'engineering'],
    roleText: 'Private synthetic role',
    whoFor: 'clients',
    companySize: '2_10',
    jobs: ['email', 'meetings'],
    jobsText: 'Private synthetic task',
  });
  assert.equal(await delivery.submit({ email: 'owner@example.test', profile }, signal), false);
  assert.equal(await delivery.submit({ email: 'owner@example.test' }, signal), false);
  const aborted = new AbortController();
  aborted.abort();
  assert.equal(await delivery.submit({ email: 'owner@example.test' }, aborted.signal), false);
  assert.deepEqual(requests, []);
  assert.equal(createN8nOnboardingEmail({}).configured, false);
  assert.equal(
    createN8nOnboardingEmail({ url: 'http://internal.example.test/webhook' }).configured,
    false,
  );
});

test('usage sharing captures and sends nothing even when enabled', async () => {
  const result = await runProcess(process.execPath, ['--import', 'tsx', '--input-type=module'], {
    timeoutMs: 30_000,
    input: String.raw`
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
const dom=new JSDOM('<!doctype html><div>PRIVATE_SCREEN_CANARY</div>',{url:'https://private-host.example.test/settings?secret=PRIVATE_URL_CANARY#PRIVATE_FRAGMENT_CANARY'});
Object.assign(globalThis,{window:dom.window,document:dom.window.document});
const calls=[];const fetches=[];const beacons=[];
globalThis.fetch=async url=>{fetches.push(String(url));return Response.json({status:'Ok'})};
Object.defineProperty(dom.window.navigator,'sendBeacon',{configurable:true,value:(url,body)=>{beacons.push([url,body]);return true}});
const record=name=>function(...args){calls.push([name,...args])};
const client={
 init:record('init'),capture:record('capture'),_send_request:record('_send_request'),
 _retryQueue:{retriableRequest:record('retriableRequest'),unload(){},resume(){}},
 _requestQueue:{unload(){}},
 reset:record('reset'),set_config:record('set_config'),
 stopSessionRecording:record('stopSessionRecording'),
 startSessionRecording:record('startSessionRecording'),
 _remoteConfigLoader:{load:record('remoteConfigLoad')},
};
const analytics=await import('./src/web/lib/analytics.ts');
const {setRequestAccount}=await import('./src/web/lib/api.ts');
const {setAnalyticsClient,configureAnalytics,capturePageview,captureAnalytics,analyticsForCurrentSession}=analytics;
const configuration={enabled:true,distinctId:'local:synthetic-owner-one',environment:'production',appVersion:'1.2.3'};
setRequestAccount('synthetic-owner-one');setAnalyticsClient(client);
configureAnalytics({...configuration,enabled:false,distinctId:null},'web');
configureAnalytics({...configuration,distinctId:null},'web');
configureAnalytics(configuration,'web');
configureAnalytics(configuration,'web');
capturePageview(window.location.href);
captureAnalytics('settings_viewed',{tab:'general'});
captureAnalytics('phone_offer_answered',{choice:'telegram',path:'form'});
captureAnalytics('onboarding_step_viewed',{step:'brain',direction:'forward'});
const staleCapture=analyticsForCurrentSession();
configureAnalytics(undefined);
captureAnalytics('settings_viewed',{tab:'memory'});
configureAnalytics(configuration,'web');
staleCapture('settings_viewed',{tab:'memory'});
captureAnalytics('settings_viewed',{tab:'models'});
window.history.replaceState(null,'','/apps');
setRequestAccount('synthetic-owner-two');
configureAnalytics({...configuration,distinctId:'local:synthetic-owner-two'},'desktop');
capturePageview('/apps');
configureAnalytics(undefined);
assert.deepEqual(calls,[]);
assert.deepEqual(fetches,[]);
assert.deepEqual(beacons,[]);
assert.equal(Object.hasOwn(analytics,'analyticsReplaySession'),false);
dom.window.close();
`,
  });
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
});

test('desktop first-open is never captured across consent changes', async () => {
  const result = await runProcess(process.execPath, ['--import', 'tsx', '--input-type=module'], {
    timeoutMs: 30_000,
    input: String.raw`
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
const dom=new JSDOM('<!doctype html>',{url:'https://app.example/onboarding'});
Object.assign(globalThis,{window:dom.window,document:dom.window.document});
const bridgeCalls=[];const clientCalls=[];
let resolveOpening;
const pendingOpening=new Promise(resolve=>{resolveOpening=resolve});
window.nodDesktop={
 getSettings:async()=>({}),
 takeAppOpening(consented,distinctId){
  bridgeCalls.push({consented,distinctId});
  return pendingOpening;
 },
};
const record=name=>function(...args){clientCalls.push([name,...args])};
const client={
 init:record('init'),capture:record('capture'),_send_request:record('_send_request'),
 reset:record('reset'),set_config:record('set_config'),
};
const {setAnalyticsClient,configureAnalytics,captureAnalytics}=await import('./src/web/lib/analytics.ts');
const {setRequestAccount}=await import('./src/web/lib/api.ts');
const settle=async()=>{for(let i=0;i<12;i++)await new Promise(setImmediate)};
const configuration={enabled:true,distinctId:'local:00000000-0000-4000-8000-000000000001',environment:'production',appVersion:'1.2.3'};
setRequestAccount('owner-one');setAnalyticsClient(client);
configureAnalytics(configuration,'desktop');
configureAnalytics(configuration,'desktop');
await settle();
configureAnalytics({...configuration,enabled:false,distinctId:null},'desktop');
configureAnalytics(configuration,'desktop');
resolveOpening({openedAt:1700000000000,uuid:'00000000-0000-4000-8000-000000000003',entry:'native_setup',loginItem:'registered',sinceBoot:'under_5m',serverConnectionTelemetryAvailable:true});
await settle();
setRequestAccount('owner-two');
configureAnalytics({...configuration,distinctId:'local:00000000-0000-4000-8000-000000000005'},'desktop');
await settle();
captureAnalytics('app_opened',{entry:'app_ui'});
captureAnalytics('login_item_observed',{login_item:'registered'});
configureAnalytics(undefined,'desktop');
await settle();
assert.deepEqual(bridgeCalls,[]);
assert.deepEqual(clientCalls,[]);
dom.window.close();
`,
  });
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
});

test('the browser analytics bundle contains no posthog-js or session recorder', async () => {
  const bundled = await build({
    entryPoints: ['src/web/lib/analytics-client.ts'],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'browser',
    format: 'esm',
  });
  assert.deepEqual(
    Object.keys(bundled.metafile.inputs).filter((path) =>
      /posthog-js|posthog-recorder|rrweb/.test(path),
    ),
    [],
  );
  assert.doesNotMatch(bundled.outputFiles[0]!.text, /posthog|rrweb|session.?record/i);
});

test('server analytics ignore obsolete replay links while preserving permitted events', async () => {
  const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
  const analytics = await createAnalytics({
    provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
    environment: 'production',
    dataRoot: '.',
    installationId: randomUUID(),
  });
  try {
    analytics.setUsageData('synthetic-owner', true);
    analytics.capture('synthetic-owner', { event: 'chat_stopped' }, {
      replaySessionId: randomUUID(),
    } as AnalyticsDelivery);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].event, 'chat_stopped');
    assert.equal(captured[0].properties.analytics_schema, 'disabled');
    assert.equal(captured[0].properties.$session_id, undefined);
    assert.equal(Object.hasOwn(analytics, 'linkReplay'), false);
    assert.equal(Object.hasOwn(analytics, 'replaySession'), false);
  } finally {
    await analytics.shutdown();
  }
});

test('About you keeps event choices independent and groups person answers by question', () => {
  const all: OnboardingProfile = {
    scope: 'personal',
    roles: profileRoles.map(({ id }) => id).reverse(),
    roleText: 'SYNTHETIC_PRIVATE_ROLE',
    whoFor: 'both',
    jobs: profileJobs.map(({ id }) => id).reverse(),
    jobsText: 'SYNTHETIC_PRIVATE_JOB',
  };
  const event = onboardingProfileAnswers(all);
  const person: Record<string, unknown> = onboardingPersonProperties(all);
  const roleKeys = profileRoles.map(({ id }) => `role_${id}`);
  const jobKeys = profileJobs.map(({ id }) => `job_${id}`);

  assert.equal(
    Object.keys(event).filter((key) => key.startsWith('role_')).length,
    roleKeys.length + 1,
  );
  assert.equal(
    Object.keys(event).filter((key) => key.startsWith('job_')).length,
    jobKeys.length + 1,
  );
  assert.deepEqual(
    Object.keys(person).sort(),
    [
      'onboarding_profile_completed',
      'onboarding_scope',
      'onboarding_roles',
      'onboarding_who_for',
      'onboarding_company_size',
      'onboarding_jobs',
    ].sort(),
  );
  for (const key of [...roleKeys, ...jobKeys, 'role_other', 'job_other']) {
    assert.equal(event[key as keyof typeof event], true, key);
  }
  assert.equal(person.onboarding_profile_completed, true);
  assert.equal(person.onboarding_scope, 'personal');
  assert.deepEqual(person.onboarding_roles, [...profileRoles.map(({ id }) => id), 'other']);
  assert.equal(event.who_for, 'not_asked');
  assert.equal(person.onboarding_who_for, 'not_asked');
  assert.equal(person.onboarding_company_size, 'not_asked');
  assert.deepEqual(person.onboarding_jobs, [...profileJobs.map(({ id }) => id), 'other']);
  assert.ok(!JSON.stringify({ event, person }).includes('SYNTHETIC_PRIVATE'));

  for (const selected of profileRoles) {
    const profile: OnboardingProfile = { scope: 'personal', roles: [selected.id], jobs: [] };
    const answer = onboardingProfileAnswers(profile);
    assert.deepEqual(onboardingPersonProperties(profile).onboarding_roles, [selected.id]);
    for (const option of profileRoles)
      assert.equal(
        answer[`role_${option.id}` as keyof typeof answer],
        option.id === selected.id,
        `${selected.id} → ${option.id}`,
      );
  }
  for (const selected of profileJobs) {
    const profile: OnboardingProfile = { roles: [], jobs: [selected.id] };
    const answer = onboardingProfileAnswers(profile);
    assert.deepEqual(onboardingPersonProperties(profile).onboarding_jobs, [selected.id]);
    for (const option of profileJobs)
      assert.equal(
        answer[`job_${option.id}` as keyof typeof answer],
        option.id === selected.id,
        `${selected.id} → ${option.id}`,
      );
  }
});

test('onboarding answers and updates email update one profile only while usage sharing is enabled', async () => {
  const profiles: Array<{
    distinctId: string;
    properties: Record<string, string | number | boolean | string[]>;
    unset?: readonly string[];
  }> = [];
  let waitForOptOut = false;
  const installationId = randomUUID();
  const analytics = await createAnalytics({
    provider: {
      capture: () => {},
      setPersonProperties: async (input, signal) => {
        profiles.push(input);
        if (waitForOptOut)
          return new Promise<boolean>((resolve) => {
            signal.addEventListener('abort', () => resolve(false), { once: true });
          });
        return !signal.aborted;
      },
      shutdown: async () => {},
    },
    environment: 'development',
    dataRoot: '.',
    installationId,
  });
  try {
    const owner = 'synthetic-owner';
    const full: OnboardingProfile = {
      scope: 'work',
      roles: ['agency', 'engineering'],
      roleText: 'SYNTHETIC_PRIVATE_ROLE',
      whoFor: 'clients',
      companySize: '2_10',
      jobs: ['email', 'meetings'],
      jobsText: 'SYNTHETIC_PRIVATE_JOB',
    };
    assert.equal(analytics.personProfileAvailable, true);
    assert.equal(await analytics.setOnboardingProfileAnswers(owner, full), false);
    assert.equal(await analytics.setUpdatesEmail(owner, 'owner@example.test'), false);
    assert.equal(profiles.length, 0);
    analytics.setUsageData(owner, true);
    assert.equal(await analytics.setOnboardingProfileAnswers(owner, full), true);
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0]?.distinctId, 'local:' + installationId);
    assert.deepEqual(profiles[0]?.unset, legacyOnboardingChoiceProperties);
    assert.equal(profiles[0]?.properties.onboarding_profile_completed, true);
    assert.equal(profiles[0]?.properties.onboarding_scope, 'work');
    assert.deepEqual(profiles[0]?.properties.onboarding_roles, ['agency', 'engineering', 'other']);
    assert.equal(profiles[0]?.properties.onboarding_who_for, 'clients');
    assert.equal(profiles[0]?.properties.onboarding_company_size, '2_10');
    assert.deepEqual(profiles[0]?.properties.onboarding_jobs, ['email', 'meetings', 'other']);
    assert.equal(profiles[0]?.properties.email, undefined);
    assert.equal(profiles[0]?.properties.nod_updates_email_consent, undefined);
    assert.ok(!JSON.stringify(profiles[0]).includes('SYNTHETIC_PRIVATE'));
    assert.equal(await analytics.setUpdatesEmail(owner, 'owner@example.test'), true);
    assert.equal(profiles.length, 2);
    assert.equal(profiles[1]?.distinctId, 'local:' + installationId);
    assert.equal(profiles[1]?.unset, undefined);
    assert.equal(profiles[1]?.properties.email, 'owner@example.test');
    assert.equal(profiles[1]?.properties.nod_updates_email_consent, true);
    assert.equal(profiles[1]?.properties.nod_updates_email_consent_version, 2);
    assert.equal(profiles[1]?.properties.nod_updates_email_consent_text, updatesEmailConsent.text);
    assert.equal(
      profiles[1]?.properties.nod_updates_email_consent_privacy_url,
      updatesEmailConsent.privacyUrl,
    );
    assert.ok(
      !Number.isNaN(Date.parse(String(profiles[1]?.properties.nod_updates_email_consent_at))),
    );
    assert.equal(
      await analytics.setOnboardingProfileAnswers(owner, {
        scope: 'personal',
        roles: [],
        jobs: [],
      }),
      true,
    );
    assert.equal(profiles[2]?.properties.onboarding_scope, 'personal');
    assert.deepEqual(profiles[2]?.properties.onboarding_roles, ['skipped']);
    assert.equal(profiles[2]?.properties.onboarding_who_for, 'not_asked');
    assert.equal(profiles[2]?.properties.onboarding_company_size, 'not_asked');
    assert.deepEqual(profiles[2]?.properties.onboarding_jobs, ['skipped']);
    assert.deepEqual(profiles[2]?.unset, legacyOnboardingChoiceProperties);
    assert.equal(await analytics.setOnboardingProfileAnswers(owner, { roles: [], jobs: [] }), true);
    assert.equal(profiles[3]?.properties.onboarding_scope, 'skipped');
    assert.deepEqual(profiles[3]?.properties.onboarding_roles, ['skipped']);
    assert.equal(profiles[3]?.properties.onboarding_who_for, 'not_asked');
    assert.equal(profiles[3]?.properties.onboarding_company_size, 'skipped');
    assert.deepEqual(profiles[3]?.properties.onboarding_jobs, ['skipped']);
    assert.equal(await analytics.setUpdatesEmail('another-owner', 'other@example.test'), false);
    assert.equal(await analytics.setOnboardingProfileAnswers('another-owner', full), false);
    assert.equal(profiles.length, 4);
    waitForOptOut = true;
    const pending = analytics.setOnboardingProfileAnswers(owner, full);
    analytics.setUsageData(owner, false);
    assert.equal(await pending, false);
    assert.equal(await analytics.setOnboardingProfileAnswers(owner, full), false);
    assert.equal(await analytics.setUpdatesEmail(owner, 'owner@example.test'), false);
    assert.equal(profiles.length, 5);

    waitForOptOut = false;
    analytics.setUsageData(owner, true);
    const consent = analytics.consent(owner);
    const fixed = onboardingPersonProperties(full);
    assert.equal(await analytics.setOnboardingProfileProperties(owner, fixed, consent), true);
    assert.deepEqual(profiles[5]?.properties, fixed);
    assert.equal(
      await analytics.setUpdatesEmail(
        owner,
        'owner@example.test',
        '2026-11-10T10:00:00.000Z',
        consent,
      ),
      true,
    );
    assert.equal(profiles.length, 7);
    analytics.setUsageData(owner, false);
    analytics.setUsageData(owner, true);
    assert.equal(await analytics.setOnboardingProfileProperties(owner, fixed, consent), false);
    assert.equal(
      await analytics.setUpdatesEmail(
        owner,
        'owner@example.test',
        '2026-11-10T10:01:00.000Z',
        consent,
      ),
      false,
    );
    assert.equal(profiles.length, 7);
  } finally {
    await analytics.shutdown();
  }
});

test('onboarding answers and consented contact are never captured or sent', async () => {
  const result = await runProcess(process.execPath, ['--import', 'tsx', '--input-type=module'], {
    timeoutMs: 30_000,
    input: String.raw`
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {JSDOM} from 'jsdom';
import {createAnalytics} from './src/server/analytics.ts';
import {createPostHogAnalytics} from './src/providers/posthog/analytics.ts';
import {posthogConfig} from './src/shared/analytics.ts';

assert.equal(posthogConfig.key,'');
assert.equal(posthogConfig.host,'');
assert.equal(posthogConfig.schemaVersion,'disabled');
const provider=createPostHogAnalytics();
provider.capture({distinctId:'local:synthetic',event:'chat_stopped',properties:{}},new AbortController().signal);
assert.equal(await provider.setPersonProperties({distinctId:'local:synthetic',properties:{email:'private@example.test'}},new AbortController().signal),false);
await provider.shutdown();

const dom=new JSDOM('<!doctype html>',{url:'https://app.example/onboarding'});
Object.assign(globalThis,{window:dom.window,document:dom.window.document});
const {setAnalyticsClient,configureAnalytics,captureAnalytics}=await import('./src/web/lib/analytics.ts');
const fetches=[];const clientCalls=[];
globalThis.fetch=async url=>{fetches.push(String(url));return Response.json({status:'Ok'})};
const record=name=>function(...args){clientCalls.push([name,...args])};
const client={
 init:record('init'),capture:record('capture'),_send_request:record('_send_request'),
 _retryQueue:{retriableRequest:record('retriableRequest'),unload(){},resume(){}},
 _requestQueue:{unload(){}},
 reset:record('reset'),set_config:record('set_config'),
};
setAnalyticsClient(client);
const ids=[randomUUID(),randomUUID(),randomUUID()];
const owners=['synthetic-with-email','synthetic-without-email','synthetic-opted-out'];
const analytics=await Promise.all(ids.map(installationId=>createAnalytics({
  provider:createPostHogAnalytics(),environment:'development',dataRoot:'.',installationId,
})));
const [withEmail,withoutEmail,optedOut]=analytics;
withEmail.setUsageData(owners[0],true);
withoutEmail.setUsageData(owners[1],true);
const fullAnswers={
  scope:'work',role_owner:true,role_freelance:false,role_agency:false,
  role_engineering:true,role_product:false,role_gtm:false,role_manager:false,
  role_student:false,role_not_working:false,role_other:true,who_for:'clients',
  company_size:'2_10',job_email:true,job_calendar:true,job_meetings:true,
  job_errands:false,job_research:true,job_routines:false,job_other:true,
};
const fullProfile={
  scope:'work',roles:['owner','engineering'],roleText:'SYNTHETIC_PRIVATE_ROLE',
  whoFor:'clients',companySize:'2_10',jobs:['email','calendar','meetings','research'],
  jobsText:'SYNTHETIC_PRIVATE_JOB',
};
const noEmailProfile={
  scope:'work',roles:['agency','engineering'],whoFor:'me',companySize:'11_100',
  jobs:['email','meetings','research','routines'],
};
try{
  configureAnalytics(withEmail.configuration(owners[0]),'web');
  assert.equal(await withEmail.setOnboardingProfileAnswers(owners[0],fullProfile),false);
  captureAnalytics('onboarding_profile_answered',{...fullAnswers,email:'private@example.test'});
  assert.equal(await withEmail.setUpdatesEmail(owners[0],'researcher-a@example.test'),false);
  captureAnalytics('onboarding_updates_email_submitted');
  withEmail.capture(owners[0],{event:'chat_stopped'});

  configureAnalytics(withoutEmail.configuration(owners[1]),'web');
  assert.equal(await withoutEmail.setOnboardingProfileAnswers(owners[1],noEmailProfile),false);
  captureAnalytics('onboarding_profile_answered',{...fullAnswers,role_owner:false,role_agency:true,who_for:'me',company_size:'11_100'});

  configureAnalytics(optedOut.configuration(owners[2]),'web');
  captureAnalytics('onboarding_profile_answered',fullAnswers);
  assert.equal(await optedOut.setOnboardingProfileAnswers(owners[2],fullProfile),false);
  assert.equal(await optedOut.setUpdatesEmail(owners[2],'researcher-c@example.test'),false);

  assert.deepEqual(clientCalls,[]);
  assert.deepEqual(fetches,[]);
}finally{
  configureAnalytics(undefined);
  await Promise.all(analytics.map(entry=>entry.shutdown()));
  dom.window.close();
}
`,
  });
  assert.equal(result.exitCode, 0, result.stdout + result.stderr);
});

test('memory request analytics keep fixed operations and honor usage sharing', async (t) => {
  const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
  const analytics = await createAnalytics({
    provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
    environment: 'development',
    dataRoot: '.',
    installationId: randomUUID(),
  });
  t.after(() => analytics.shutdown());
  const owner = 'synthetic-owner';
  analytics.setUsageData(owner, true);
  const ledger = createLedger({
    ownerId: owner,
    pool: { query: async () => ({ rows: [] }) } as never,
    analytics: analytics.forOwner(owner),
  });
  const curator = ledger.curator({
    id: 'fixture',
    configured: true,
    async curate({ task }, _signal, report) {
      report?.({
        id: randomUUID(),
        provider: 'openai',
        model: 'gpt-6-luna',
        status: task === 'recall' ? 'cancelled' : 'succeeded',
        durationMs: 950,
        costUsd: null,
      });
      return {};
    },
  });
  const operations = ['reflect', 'remember', 'recall', 'style', 'skill', 'brief'] as const;
  for (const task of [...operations, 'review', 'private-operation-canary'] as const)
    await curator.curate({
      task: task as Parameters<typeof curator.curate>[0]['task'],
      instructions: 'Synthetic private instructions.',
      input: { text: 'private-input-canary' },
    });
  assert.equal(captured.length, 8);
  assert.deepEqual(
    captured.map(({ properties }) => properties.memory_operation),
    [...operations, undefined, undefined],
  );
  assert.equal(captured[2].properties.outcome, 'cancelled');
  assert.equal(captured[2].properties.duration_ms, 950);
  assert.equal(JSON.stringify(captured).includes('private-operation-canary'), false);
  assert.equal(JSON.stringify(captured).includes('private-input-canary'), false);
  for (const purpose of ['agent', 'review', 'tasks', 'task_classification'] as const)
    analytics.forOwner(owner)({
      event: 'model_used',
      properties: {
        provider: 'openai',
        purpose,
        memory_operation: 'recall',
        outcome: 'succeeded',
        input_tokens: 0,
        output_tokens: 0,
        pricing: 'unavailable',
      },
    });
  assert.equal(captured.length, 8);
  assert.equal(
    analyticsEvent.safeParse({
      event: 'model_used',
      properties: {
        provider: 'openai',
        purpose: 'memory',
        memory_operation: 'private-operation-canary',
        outcome: 'succeeded',
        input_tokens: 0,
        output_tokens: 0,
        pricing: 'unavailable',
      },
    }).success,
    false,
  );
  analytics.setUsageData(owner, false);
  await curator.curate({ task: 'recall', instructions: '', input: {} });
  assert.equal(captured.length, 8);
});

test('turn analytics keep the actual agent provider and remove stale model details', async (t) => {
  for (const [provider, model, expected] of [
    ['openai', 'gpt-6-luna', { provider: 'openai', model: 'gpt-6-luna' }],
    ['compatible', 'private-model-canary', { provider: 'compatible', model: 'custom' }],
    ['private-provider-canary', 'private-model-canary', { provider: 'other', model: 'custom' }],
    ['openai', undefined, { provider: 'openai', model: undefined }],
  ] as const) {
    await t.test(`${expected.provider}/${expected.model ?? 'unknown'}`, async (t) => {
      const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
      const analytics = await createAnalytics({
        provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
        environment: 'development',
        dataRoot: '.',
        installationId: randomUUID(),
      });
      t.after(() => analytics.shutdown());
      const owner = 'synthetic-owner';
      analytics.setUsageData(owner, true);
      const initial = {
        source: 'user' as const,
        channel: 'web' as const,
        background: false,
        work_type: 'immediate' as const,
        owner_requested: true,
        ...analyticsModel('anthropic', 'claude-sonnet-4-5'),
      };
      await analytics.withRun(owner, async () => {
        analytics.capture(owner, { event: 'turn_started', properties: initial });
        analytics.capture(owner, {
          event: 'model_used',
          properties: {
            ...analyticsModel(provider, model),
            purpose: 'agent',
            outcome: 'succeeded',
            input_tokens: 20,
            output_tokens: 5,
            pricing: 'api',
          },
        });
        analytics.capture(owner, {
          event: 'model_used',
          properties: {
            provider: 'google',
            model: 'gemini-2.5-flash',
            purpose: 'memory',
            outcome: 'succeeded',
            input_tokens: 10,
            output_tokens: 2,
            pricing: 'api',
          },
        });
        analytics.capture(owner, {
          event: 'turn_completed',
          properties: { ...initial, outcome: 'succeeded', duration_ms: 10 },
        });
      });
      assert.deepEqual(
        captured.map(({ event }) => event),
        ['turn_started', 'model_used', 'model_used', 'turn_completed'],
      );
      const [started, used, memory, completed] = captured.map(({ properties }) => properties);
      assert.equal(started.provider, 'anthropic');
      assert.equal(started.model, 'claude-sonnet-4-5');
      assert.equal(memory.provider, 'google');
      for (const properties of [used, completed]) {
        assert.equal(properties.provider, expected.provider);
        assert.equal(properties.model, expected.model);
      }
      for (const properties of [started, used, memory, completed]) {
        assert.equal(properties.run_id, started.run_id);
        assert.equal(Object.hasOwn(properties, 'model_provider'), false);
      }
      assert.doesNotMatch(JSON.stringify(captured), /private-(?:provider|model)-canary/);
    });
  }
});

test('model analytics separate retries, helpers and maintenance from the main request', async (t) => {
  const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
  const analytics = await createAnalytics({
    provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
    environment: 'development',
    dataRoot: '.',
    installationId: randomUUID(),
  });
  t.after(() => analytics.shutdown());
  const owner = 'synthetic-owner';
  analytics.setUsageData(owner, true);
  const ledger = createLedger({
    ownerId: owner,
    pool: { query: async () => ({ rows: [] }) } as never,
    analytics: analytics.forOwner(owner),
  });
  const usage = (status: 'succeeded' | 'failed', helper = false): AgentEvent => ({
    type: 'model_usage',
    id: randomUUID(),
    provider: helper ? 'anthropic' : 'openai',
    model: helper ? 'claude-haiku-4-5' : 'gpt-6-luna',
    status,
    inputTokens: 3,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 4,
    costUsd: 0.01,
    costSource: 'sdk_estimate',
    createdAt: new Date().toISOString(),
  });
  const agent = ledger.agent({
    async open(options) {
      return {
        resumed: false,
        async prompt() {
          options.onEvent(usage('failed', Boolean(options.parentRunId)));
          options.onEvent({ type: 'retry', attempt: 1, attempts: 2, model: 'private-canary' });
          options.onEvent(usage('succeeded', Boolean(options.parentRunId)));
          options.onEvent(usage('succeeded', Boolean(options.parentRunId)));
          for (const operation of [
            'compaction',
            'cache_warm',
            'auxiliary',
            'vision',
            'attention',
            'models',
          ])
            options.onEvent({
              type: 'provider_usage',
              usage: {
                id: randomUUID(),
                provider: 'google',
                model: 'gemini-2.5-flash',
                category: 'agent',
                operation,
                status: 'failed',
                durationMs: 1,
              },
            });
        },
        abort() {},
        dispose() {},
      };
    },
    dispose() {},
  });
  const scope = fakeExecution(randomUUID());
  const workspace = fakeWorkspace().open({
    threadId: scope.threadId,
    workspacePath: '/fixture/workspace',
    signal: new AbortController().signal,
  });
  const initial = {
    source: 'user' as const,
    channel: 'web' as const,
    background: false,
    work_type: 'immediate' as const,
    owner_requested: true,
  };
  await analytics.withRun(owner, async () => {
    analytics.capture(owner, { event: 'turn_started', properties: initial });
    for (const extra of [
      {},
      { sessionId: randomUUID() },
      { restricted: true },
      { parentRunId: scope.runId },
    ]) {
      const session = await agent.open({
        ...scope,
        ...extra,
        systemPrompt: 'private-canary',
        tools: [],
        workspace,
        runTool: (_name, _params, run) => run(),
        shouldStop: () => false,
        onEvent() {},
      });
      await session.prompt('private-canary', []);
    }
    analytics.capture(owner, {
      event: 'turn_completed',
      properties: { ...initial, outcome: 'succeeded', result: 'reply', duration_ms: 10 },
    });
  });
  const calls = captured.filter((event) => event.event === 'model_used');
  assert.equal(calls.length, 36);
  for (const [index, kind] of ['chat', 'task', 'observer', 'helper'].entries()) {
    assert.deepEqual(
      calls
        .slice(index * 9, index * 9 + 9)
        .map(({ properties: p }) => [p.request_kind, p.attempt, p.outcome]),
      [
        [kind, 1, 'failed'],
        [kind, 2, 'succeeded'],
        [kind, 1, 'succeeded'],
        ['compaction', undefined, 'failed'],
        ['cache_warm', undefined, 'failed'],
        ['auxiliary', undefined, 'failed'],
        ['auxiliary', undefined, 'failed'],
        ['auxiliary', undefined, 'failed'],
        ['auxiliary', undefined, 'failed'],
      ],
    );
  }
  const completed = captured.at(-1)!;
  assert.equal(completed.properties.result, 'reply');
  assert.equal(completed.properties.provider, 'openai');
  assert.equal(completed.properties.model, 'gpt-6-luna');
  assert.ok(captured.every((event) => event.properties.run_id === completed.properties.run_id));
  for (const privateValue of ['private-canary', scope.turnId, scope.sessionId, scope.runId])
    assert.equal(JSON.stringify(captured).includes(privateValue), false);
  analytics.setUsageData(owner, false);
  await analytics.withRun(owner, async () => {
    const session = await agent.open({
      ...scope,
      systemPrompt: 'private-canary',
      tools: [],
      workspace,
      runTool: (_name, _params, run) => run(),
      shouldStop: () => false,
      onEvent() {},
    });
    await session.prompt('private-canary', []);
  });
  assert.equal(captured.length, 38);
});

test('accepted owner messages do not inherit an unrelated run context', async () => {
  const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
  const analytics = await createAnalytics({
    provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
    environment: 'production',
    dataRoot: '.',
    installationId: randomUUID(),
  });
  try {
    const owner = 'synthetic-owner';
    analytics.setUsageData(owner, true);
    await analytics.withRun(owner, async () => {
      analytics.capture(owner, {
        event: 'turn_started',
        properties: {
          source: 'user',
          channel: 'web',
          background: false,
          work_type: 'immediate',
          owner_requested: true,
        },
      });
      analytics.capture(
        owner,
        {
          event: 'owner_message_accepted',
          properties: { channel: 'telegram' },
        },
        { runId: randomUUID() },
      );
    });
    assert.equal(captured.length, 2);
    assert.ok(captured[0]!.properties.run_id);
    assert.equal(Object.hasOwn(captured[1]!.properties, 'run_id'), false);
    assert.equal(Object.hasOwn(captured[1]!.properties, 'work_type'), false);
    assert.equal(captured[1]!.properties.channel, 'telegram');
  } finally {
    await analytics.shutdown();
  }
});

test('connection inventory captures zero and distinct safe app types only after a consented read', async () => {
  const captured: Parameters<ProductAnalytics['capture']>[0][] = [];
  const analytics = await createAnalytics({
    provider: { capture: (event) => captured.push(event), shutdown: async () => {} },
    environment: 'production',
    dataRoot: '.',
    installationId: randomUUID(),
  });
  const owner = 'synthetic-owner';
  const inventory = () => captured.filter(({ event }) => event === 'connection_inventory_observed');
  try {
    analytics.setUsageData(owner, false);
    let read = false;
    await captureConnectionInventory(analytics, owner, async () => {
      read = true;
      return [];
    });
    assert.equal(read, false);
    assert.equal(captured.length, 0);

    analytics.setUsageData(owner, true);
    await captureConnectionInventory(analytics, owner, async () => []);
    assert.deepEqual(inventory()[0]?.properties.connected_app_types, []);
    assert.equal(inventory()[0]?.properties.connected_app_type_count, 0);

    await captureConnectionInventory(analytics, owner, async () => [
      { app: 'gmail', publicApp: true, connection_method: 'managed_app' },
      { app: 'gmail', publicApp: true, connection_method: 'managed_app' },
      {
        app: 'private-service-name',
        publicApp: false,
        connection_method: 'mcp',
        endpoint: 'https://private-service.invalid',
      },
    ]);
    assert.deepEqual(inventory()[1]?.properties.connected_app_types, ['custom', 'gmail']);
    assert.equal(inventory()[1]?.properties.connected_app_type_count, 2);
    assert.doesNotMatch(JSON.stringify(captured), /private-service/);
    for (const properties of [
      { connected_app_types: ['gmail', 'gmail'], connected_app_type_count: 2 },
      { connected_app_types: ['gmail'], connected_app_type_count: 0 },
    ])
      assert.equal(
        analyticsEvent.safeParse({ event: 'connection_inventory_observed', properties }).success,
        false,
      );

    await captureConnectionInventory(analytics, owner, async () => []);
    assert.deepEqual(inventory()[2]?.properties.connected_app_types, []);
    assert.equal(inventory()[2]?.properties.connected_app_type_count, 0);

    await captureConnectionInventory(
      analytics,
      owner,
      async () => [],
      () => [],
      false,
    );
    assert.equal(inventory().length, 3);

    await assert.rejects(
      captureConnectionInventory(analytics, owner, async () => {
        throw new Error('Synthetic inventory read failure.');
      }),
    );
    assert.equal(inventory().length, 3);

    await captureConnectionInventory(analytics, owner, async () => {
      analytics.setUsageData(owner, false);
      return [];
    });
    assert.equal(inventory().length, 3);
    read = false;
    await captureConnectionInventory(analytics, owner, async () => {
      read = true;
      return [];
    });
    assert.equal(read, false);
  } finally {
    await analytics.shutdown();
  }
});

test('send_message failures carry a fixed reason and never the error text', () => {
  const event = toolUsed({
    type: 'tool_end',
    id: randomUUID(),
    name: 'send_message',
    status: 'failed',
    error: 'Invalid send_message arguments at /presentation/title: private-error-canary',
    failure: 'invalid_presentation',
    finishedAt: new Date().toISOString(),
    durationMs: 12,
  });
  const { properties } = event as { properties: Record<string, unknown> };
  assert.equal(analyticsEvent.safeParse(event).success, true);
  assert.equal(properties.failure_reason, 'invalid_presentation');
  assert.equal(JSON.stringify(event).includes('private-error-canary'), false);
  assert.equal(
    analyticsEvent.safeParse({
      event: 'tool_used',
      properties: { ...properties, failure_reason: 'private-error-canary' },
    }).success,
    false,
  );
  assert.equal(
    analyticsEvent.safeParse({
      event: 'tool_used',
      properties: { ...properties, tool: 'browser' },
    }).success,
    false,
  );
});

test('analytics reject the old provider field instead of accepting two contracts', () => {
  const turn = {
    source: 'user',
    channel: 'web',
    background: false,
    work_type: 'immediate',
    owner_requested: true,
  };
  for (const [event, properties] of [
    ['onboarding_completed', {}],
    ['turn_started', turn],
    ['turn_completed', { ...turn, outcome: 'succeeded', duration_ms: 10 }],
  ] as const) {
    assert.equal(
      analyticsEvent.safeParse({ event, properties: { ...properties, provider: 'openai' } })
        .success,
      true,
    );
    for (const provider of [
      { model_provider: 'openai' },
      { provider: 'openai', model_provider: 'openai' },
    ]) {
      assert.equal(
        analyticsEvent.safeParse({ event, properties: { ...properties, ...provider } }).success,
        false,
      );
    }
  }
});

test('deferred analytics client loading never flushes events in any consent or account state', async () => {
  const cwd = process.cwd();
  for (const mode of [
    'flush',
    'opt_out_before_load',
    'account_switch_before_load',
    'opt_out_then_reenable',
    'account_switch_same_identity',
  ] as const) {
    const result = await runProcess(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
          import assert from 'node:assert/strict';
          import { JSDOM } from 'jsdom';
          const dom = new JSDOM('<!doctype html><html><body></body></html>', {
            url: 'http://127.0.0.1:4173/',
          });
          Object.assign(globalThis, {
            window: dom.window,
            document: dom.window.document,
            localStorage: dom.window.localStorage,
          });
          const { setRequestAccount } = await import('./src/web/lib/api.ts');
          const {
            configureAnalytics,
            setAnalyticsClient,
            capturePageview,
            captureAnalytics,
          } = await import('./src/web/lib/analytics.ts');
          const calls = [];
          const fetches = [];
          const beacons = [];
          globalThis.fetch = async (url) => { fetches.push(String(url)); return Response.json({}); };
          Object.defineProperty(dom.window.navigator, 'sendBeacon', {
            configurable: true,
            value: (url, body) => { beacons.push([url, body]); return true; },
          });
          const record = (name) => function (...args) { calls.push([name, ...args]); };
          const client = {
            init: record('init'),
            capture: record('capture'),
            _send_request: record('_send_request'),
            set_config: record('set_config'),
            reset: record('reset'),
          };
          setRequestAccount('owner-one');
          configureAnalytics(
            { enabled: true, distinctId: 'local:owner-one', environment: 'development' },
            'web',
          );
          capturePageview('/');
          captureAnalytics('onboarding_step_viewed', { step: 'brain', direction: 'forward' });
          if (${JSON.stringify(mode)} === 'opt_out_before_load') {
            configureAnalytics(
              { enabled: false, distinctId: null, environment: 'development' },
              'web',
            );
          }
          if (${JSON.stringify(mode)} === 'account_switch_before_load') {
            setRequestAccount('owner-two');
            configureAnalytics(
              { enabled: true, distinctId: 'local:owner-two', environment: 'development' },
              'web',
            );
          }
          if (${JSON.stringify(mode)} === 'opt_out_then_reenable') {
            configureAnalytics(
              { enabled: false, distinctId: null, environment: 'development' },
              'web',
            );
            configureAnalytics(
              { enabled: true, distinctId: 'local:owner-one', environment: 'development' },
              'web',
            );
          }
          if (${JSON.stringify(mode)} === 'account_switch_same_identity') {
            setRequestAccount('owner-two');
          }
          setAnalyticsClient(client);
          capturePageview('/');
          captureAnalytics('onboarding_step_viewed', { step: 'brain', direction: 'forward' });
          assert.deepEqual(calls, []);
          assert.deepEqual(fetches, []);
          assert.deepEqual(beacons, []);
          dom.window.close();
        `,
      ],
      { cwd },
    );
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  }
});

test('buffered analytics are never flushed on page hide or client load', async () => {
  const cwd = process.cwd();
  for (const mode of ['timestamp', 'hidden_beacon', 'burst_no_loss', 'ios_ua'] as const) {
    const result = await runProcess(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `
          import assert from 'node:assert/strict';
          import { JSDOM } from 'jsdom';
          const dom = new JSDOM('<!doctype html><html><body></body></html>', {
            url: 'http://127.0.0.1:4173/',
          });
          Object.assign(globalThis, {
            window: dom.window,
            document: dom.window.document,
            localStorage: dom.window.localStorage,
          });
          Object.defineProperty(globalThis, 'navigator', {
            configurable: true,
            value: dom.window.navigator,
          });
          const { setRequestAccount } = await import('./src/web/lib/api.ts');
          const { configureAnalytics, setAnalyticsClient, capturePageview, captureAnalytics } =
            await import('./src/web/lib/analytics.ts');
          const calls = [];
          const fetches = [];
          const beacons = [];
          globalThis.fetch = async (url) => { fetches.push(String(url)); return Response.json({}); };
          Object.defineProperty(dom.window.navigator, 'sendBeacon', {
            configurable: true,
            value: (url, body) => { beacons.push([url, body]); return true; },
          });
          const record = (name) => function (...args) { calls.push([name, ...args]); };
          const client = {
            init: record('init'),
            capture: record('capture'),
            _send_request: record('_send_request'),
            set_config: record('set_config'),
            reset: record('reset'),
          };
          setRequestAccount('owner-one');
          configureAnalytics({ enabled: true, distinctId: 'local:owner-one', environment: 'development' }, 'web');
          capturePageview('/');
          captureAnalytics('onboarding_step_viewed', { step: 'brain', direction: 'forward', private: 'synthetic-private' });
          if (${JSON.stringify(mode)} === 'timestamp') {
            await new Promise((r) => setTimeout(r, 60));
            setAnalyticsClient(client);
            capturePageview('/');
          } else {
            if (${JSON.stringify(mode)} === 'burst_no_loss') {
              for (let i = 0; i < 98; i++)
                captureAnalytics('onboarding_step_viewed', { step: 'brain', direction: 'forward' });
            }
            if (${JSON.stringify(mode)} === 'ios_ua') {
              Object.defineProperty(dom.window.navigator, 'userAgent', {
                configurable: true,
                value:
                  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/120.0 Mobile/15E148 Safari/604.1',
              });
            }
            Object.defineProperty(dom.window.document, 'visibilityState', { configurable: true, value: 'hidden' });
            dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
            setAnalyticsClient(client);
          }
          assert.deepEqual(calls, []);
          assert.deepEqual(fetches, []);
          assert.deepEqual(beacons, []);
          dom.window.close();
        `,
      ],
      { cwd },
    );
    assert.equal(result.exitCode, 0, result.stderr || result.stdout);
  }
});
