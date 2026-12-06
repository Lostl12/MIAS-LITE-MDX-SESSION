import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectRunningCommit, resolveRepo, resolveBranch, redeployMethod, decide, sameCommit,
  fetchLatestCommit, triggerRedeploy, createStaleGuard, DEFAULT_REPO
} from '../lib/stale-guard.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const res = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => body, json: async () => JSON.parse(body) });

test('detects the running commit from the host', () => {
  assert.deepEqual(detectRunningCommit({ RAILWAY_GIT_COMMIT_SHA: A }, '/nonexistent'), { sha: A, source: 'RAILWAY_GIT_COMMIT_SHA' });
  assert.equal(detectRunningCommit({ RENDER_GIT_COMMIT: B }, '/nonexistent').sha, B);
  assert.equal(detectRunningCommit({ SOURCE_VERSION: 'not-a-sha' }, '/nonexistent').source, 'unknown');
});

test('repo and branch default to this repo on main', () => {
  assert.equal(resolveRepo({}), DEFAULT_REPO);
  assert.equal(resolveRepo({ RAILWAY_GIT_REPO_OWNER: 'me', RAILWAY_GIT_REPO_NAME: 'site' }), 'me/site');
  assert.equal(resolveBranch({}), 'main');
  assert.equal(resolveBranch({ RAILWAY_GIT_BRANCH: 'prod' }), 'prod');
});

test('redeploy method needs credentials', () => {
  assert.equal(redeployMethod({}), 'off');
  assert.equal(redeployMethod({ RAILWAY_TOKEN: 't' }), 'off');
  assert.equal(redeployMethod({ RAILWAY_TOKEN: 't', RAILWAY_SERVICE_ID: 's', RAILWAY_ENVIRONMENT_ID: 'e' }), 'railway');
  assert.equal(redeployMethod({ DEPLOY_HOOK_URL: 'https://api.render.com/deploy/x' }), 'hook');
});

test('short and long shas of the same commit match', () => {
  assert.ok(sameCommit(A, A.slice(0, 7)));
  assert.ok(!sameCommit(A, B));
  assert.ok(!sameCommit('', A));
});

test('never redeploys while a pairing is running', () => {
  const base = { running: A, latest: B, lastTriggered: '', lastTriggeredAt: 0, now: 1e9, cooldownMs: 1000, method: 'railway' };
  assert.equal(decide({ ...base, idle: false }), 'wait');
  assert.equal(decide({ ...base, idle: true }), 'redeploy');
  assert.equal(decide({ ...base, idle: true, latest: A }), 'current');
  assert.equal(decide({ ...base, idle: true, method: 'off' }), 'stale');
  assert.equal(decide({ ...base, idle: true, lastTriggered: B, lastTriggeredAt: 1e9 - 10 }), 'deploying');
  assert.equal(decide({ ...base, idle: true, latest: '' }), 'unknown');
});

test('fetches the latest commit with the token', async () => {
  let seen;
  const sha = await fetchLatestCommit({ repo: 'o/r', branch: 'main', token: 'tok', fetchImpl: async (url, init) => { seen = { url, init }; return res(200, B + '\n'); } });
  assert.equal(sha, B);
  assert.equal(seen.url, 'https://api.github.com/repos/o/r/commits/main');
  assert.equal(seen.init.headers.Authorization, 'Bearer tok');
  await assert.rejects(fetchLatestCommit({ repo: 'o/r', branch: 'main', fetchImpl: async () => res(404, '{}') }), /GITHUB_TOKEN/);
});

test('railway redeploy sends the exact commit', async () => {
  let body;
  const env = { RAILWAY_TOKEN: 't', RAILWAY_SERVICE_ID: 's', RAILWAY_ENVIRONMENT_ID: 'e' };
  await triggerRedeploy({ method: 'railway', sha: B, env, fetchImpl: async (url, init) => { body = JSON.parse(init.body); assert.equal(init.headers.Authorization, 'Bearer t'); return res(200, '{"data":{"serviceInstanceDeployV2":"dep1"}}'); } });
  assert.deepEqual(body.variables, { serviceId: 's', environmentId: 'e', commitSha: B });
  await assert.rejects(triggerRedeploy({ method: 'railway', sha: B, env, fetchImpl: async () => res(200, '{"errors":[{"message":"Commit not found"}]}') }), /Commit not found/);
});

test('guard waits for idle, redeploys once, then cools down', async () => {
  let idle = false;
  let deploys = 0;
  const fetchImpl = async (url) => {
    if (url.startsWith('https://api.github.com')) return res(200, B);
    deploys++;
    return res(200, '{"data":{"serviceInstanceDeployV2":"dep"}}');
  };
  const env = { RAILWAY_GIT_COMMIT_SHA: A, GITHUB_TOKEN: 'g', RAILWAY_TOKEN: 't', RAILWAY_SERVICE_ID: 's', RAILWAY_ENVIRONMENT_ID: 'e' };
  const guard = createStaleGuard({ env, cwd: '/nonexistent', isIdle: () => idle, fetchImpl, log: () => {} });
  assert.equal(await guard.check(), 'wait');
  assert.equal(deploys, 0);
  idle = true;
  assert.equal(await guard.check(), 'deploying');
  assert.equal(await guard.check(), 'deploying');
  assert.equal(deploys, 1);
  const s = guard.status();
  assert.equal(s.stale, true);
  assert.equal(s.commit, A);
  assert.equal(s.latest, B);
});
