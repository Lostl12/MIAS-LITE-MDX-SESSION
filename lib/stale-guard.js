// Stale guard: keeps the live site on the latest commit of the deploy branch.
//
// 1. Knows which commit it is running (Railway, Render, Heroku, Koyeb or a git checkout).
// 2. Every few minutes asks GitHub for the newest commit on the branch.
// 3. When the branch is ahead, it redeploys itself, but only while no pairing is in
//    progress, so nobody gets "Couldn't link device" because the server restarted.
//
// Redeploy methods (the first one configured wins):
//   - RAILWAY_TOKEN (account/workspace token) or RAILWAY_PROJECT_TOKEN: deploys the exact
//     new commit through Railway's API (serviceInstanceDeployV2). Railway fills in
//     RAILWAY_SERVICE_ID and RAILWAY_ENVIRONMENT_ID itself.
//   - DEPLOY_HOOK_URL: any deploy hook (Render, Koyeb, Coolify...) is POSTed.
// Without one of these the guard still reports "stale" in /api/version and the logs.
//
// The repo is private, so GitHub needs GITHUB_TOKEN (read access to the repo) to see
// the latest commit. Nothing here ever touches pairing, Baileys or the Android setup.
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

export const DEFAULT_REPO = 'Lostl12/MIAS-LITE-MDX-SESSION';
export const DEFAULT_BRANCH = 'main';
const SHA_RE = /^[0-9a-f]{7,40}$/i;

const asSha = (v) => {
  const s = String(v || '').trim();
  return SHA_RE.test(s) ? s.toLowerCase() : '';
};

export function sameCommit(a, b) {
  const x = asSha(a);
  const y = asSha(b);
  if (!x || !y) return false;
  const n = Math.min(x.length, y.length);
  return x.slice(0, n) === y.slice(0, n);
}

function gitHead(cwd) {
  try {
    if (!fs.existsSync(path.join(cwd, '.git'))) return '';
    return asSha(execFileSync('git', ['rev-parse', 'HEAD'], { cwd, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString());
  } catch {
    return '';
  }
}

// Which commit this process was built from.
export function detectRunningCommit(env = process.env, cwd = process.cwd()) {
  for (const key of [
    'RAILWAY_GIT_COMMIT_SHA',
    'RENDER_GIT_COMMIT',
    'SOURCE_VERSION',
    'HEROKU_SLUG_COMMIT',
    'KOYEB_GIT_SHA',
    'VERCEL_GIT_COMMIT_SHA',
    'GIT_COMMIT_SHA',
    'COMMIT_SHA'
  ]) {
    const sha = asSha(env[key]);
    if (sha) return { sha, source: key };
  }
  const head = gitHead(cwd);
  if (head) return { sha: head, source: 'git' };
  return { sha: '', source: 'unknown' };
}

export function resolveRepo(env = process.env) {
  const explicit = String(env.STALE_GUARD_REPO || env.GITHUB_REPO || '').trim();
  if (/^[\w.-]+\/[\w.-]+$/.test(explicit)) return explicit;
  const owner = String(env.RAILWAY_GIT_REPO_OWNER || '').trim();
  const name = String(env.RAILWAY_GIT_REPO_NAME || '').trim();
  if (owner && name) return `${owner}/${name}`;
  return DEFAULT_REPO;
}

export function resolveBranch(env = process.env) {
  return String(env.STALE_GUARD_BRANCH || env.RAILWAY_GIT_BRANCH || env.RENDER_GIT_BRANCH || DEFAULT_BRANCH).trim() || DEFAULT_BRANCH;
}

export function redeployMethod(env = process.env) {
  const railwayIds = env.RAILWAY_SERVICE_ID && env.RAILWAY_ENVIRONMENT_ID;
  if (railwayIds && (env.RAILWAY_TOKEN || env.RAILWAY_API_TOKEN || env.RAILWAY_PROJECT_TOKEN)) return 'railway';
  if (/^https:\/\//i.test(String(env.DEPLOY_HOOK_URL || ''))) return 'hook';
  return 'off';
}

export function isGuardEnabled(env = process.env) {
  const v = String(env.STALE_GUARD || '').trim().toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false' || v === 'no');
}

// Pure decision used by the guard (and the tests).
export function decide({ running, latest, idle, lastTriggered, lastTriggeredAt, now, cooldownMs, method }) {
  if (!running || !latest) return 'unknown';
  if (sameCommit(running, latest)) return 'current';
  if (method === 'off') return 'stale';
  if (lastTriggered && sameCommit(lastTriggered, latest) && now - lastTriggeredAt < cooldownMs) return 'deploying';
  if (!idle) return 'wait';
  return 'redeploy';
}

export async function fetchLatestCommit({ repo, branch, token, fetchImpl = globalThis.fetch, timeoutMs = 8000 }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { Accept: 'application/vnd.github.sha', 'User-Agent': 'mias-stale-guard' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`, { headers, signal: ctrl.signal });
    const body = (await res.text()).trim();
    if (!res.ok) {
      const hint = res.status === 404 || res.status === 401 ? ' (private repo: set GITHUB_TOKEN)' : '';
      throw new Error(`GitHub answered ${res.status}${hint}`);
    }
    const sha = asSha(body);
    if (!sha) throw new Error('GitHub returned no commit');
    return sha;
  } finally {
    clearTimeout(timer);
  }
}

export async function triggerRedeploy({ method, sha, env = process.env, fetchImpl = globalThis.fetch }) {
  if (method === 'railway') {
    const headers = { 'Content-Type': 'application/json' };
    if (env.RAILWAY_PROJECT_TOKEN) headers['Project-Access-Token'] = env.RAILWAY_PROJECT_TOKEN;
    else headers.Authorization = `Bearer ${env.RAILWAY_TOKEN || env.RAILWAY_API_TOKEN}`;
    const res = await fetchImpl('https://backboard.railway.com/graphql/v2', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        query: 'mutation Deploy($serviceId: String!, $environmentId: String!, $commitSha: String) { serviceInstanceDeployV2(serviceId: $serviceId, environmentId: $environmentId, commitSha: $commitSha) }',
        variables: { serviceId: env.RAILWAY_SERVICE_ID, environmentId: env.RAILWAY_ENVIRONMENT_ID, commitSha: sha }
      })
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.errors?.length) {
      throw new Error(`Railway refused the deploy: ${data?.errors?.[0]?.message || res.status}`);
    }
    return data?.data?.serviceInstanceDeployV2 || 'ok';
  }
  if (method === 'hook') {
    const res = await fetchImpl(env.DEPLOY_HOOK_URL, { method: 'POST' });
    if (!res.ok) throw new Error(`Deploy hook answered ${res.status}`);
    return 'ok';
  }
  throw new Error('No redeploy method configured');
}

export function createStaleGuard({
  env = process.env,
  cwd = process.cwd(),
  isIdle = () => true,
  log = (msg) => console.log(`[STALE-GUARD] ${msg}`),
  fetchImpl = globalThis.fetch,
  now = () => Date.now()
} = {}) {
  const running = detectRunningCommit(env, cwd);
  const repo = resolveRepo(env);
  const branch = resolveBranch(env);
  const method = redeployMethod(env);
  const enabled = isGuardEnabled(env);
  const intervalMs = Math.max(60_000, Number(env.STALE_CHECK_MS) || 5 * 60_000);
  const waitMs = 30_000;
  const cooldownMs = 15 * 60_000;

  const state = {
    latest: '',
    checkedAt: 0,
    lastError: '',
    lastTriggered: '',
    lastTriggeredAt: 0,
    pending: false,
    decision: 'unknown'
  };
  let timer = null;
  let busy = false;

  async function check() {
    if (busy) return state.decision;
    busy = true;
    try {
      try {
        state.latest = await fetchLatestCommit({ repo, branch, token: env.GITHUB_TOKEN || env.GH_TOKEN, fetchImpl });
        state.lastError = '';
      } catch (err) {
        state.lastError = err.message;
      }
      state.checkedAt = now();
      const decision = decide({
        running: running.sha,
        latest: state.latest,
        idle: Boolean(isIdle()),
        lastTriggered: state.lastTriggered,
        lastTriggeredAt: state.lastTriggeredAt,
        now: now(),
        cooldownMs,
        method
      });
      if (decision !== state.decision) {
        if (decision === 'stale') log(`running ${running.sha.slice(0, 7)} but ${branch} is at ${state.latest.slice(0, 7)}; set RAILWAY_TOKEN or DEPLOY_HOOK_URL to redeploy automatically`);
        if (decision === 'wait') log(`${branch} is at ${state.latest.slice(0, 7)}; redeploying once current pairings finish`);
        if (decision === 'unknown' && state.lastError) log(`could not check for updates: ${state.lastError}`);
      }
      state.decision = decision;
      state.pending = decision === 'wait';
      if (decision === 'redeploy') {
        state.lastTriggered = state.latest;
        state.lastTriggeredAt = now();
        try {
          await triggerRedeploy({ method, sha: state.latest, env, fetchImpl });
          state.decision = 'deploying';
          log(`redeploying ${branch}@${state.latest.slice(0, 7)} via ${method} (was ${running.sha.slice(0, 7)})`);
        } catch (err) {
          state.lastError = err.message;
          log(`redeploy failed: ${err.message}`);
        }
      }
      return state.decision;
    } finally {
      busy = false;
    }
  }

  function schedule(ms) {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      await check().catch(() => {});
      schedule(state.pending ? waitMs : intervalMs);
    }, ms);
    timer.unref?.();
  }

  return {
    start() {
      if (!enabled) {
        log('disabled (STALE_GUARD=off)');
        return;
      }
      log(`running ${running.sha ? running.sha.slice(0, 7) : 'unknown commit'} (${running.source}), watching ${repo}@${branch}, auto-redeploy: ${method}`);
      schedule(15_000);
    },
    stop() {
      clearTimeout(timer);
      timer = null;
    },
    check,
    status() {
      return {
        commit: running.sha || null,
        commitSource: running.source,
        repo,
        branch,
        latest: state.latest || null,
        stale: Boolean(running.sha && state.latest && !sameCommit(running.sha, state.latest)),
        state: enabled ? state.decision : 'disabled',
        autoRedeploy: method,
        checkedAt: state.checkedAt ? new Date(state.checkedAt).toISOString() : null,
        error: state.lastError || null
      };
    }
  };
}
