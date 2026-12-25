import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configure, rankingId } from './lib/configure.mjs';
import { KIT_DIR } from './lib/util.mjs';

// The config is tracked. Its sign-in folders are ${BENCH_...} variables (local.env): here they point
// at a throwaway folder, so nothing touches a real sign-in.
const skip = false;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-homes-'));
for (const k of ['BENCH_KIT_CLAUDE_HOME', 'BENCH_CLAUDE_HOME_2', 'BENCH_CLAUDE_HOME_3']) process.env[k] = path.join(scratch, k);
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

test('the tracked config names no person, home folder or sign-in folder', () => {
  for (const f of fs.readdirSync(path.join(KIT_DIR, 'config')).filter((n) => n.endsWith('.json'))) {
    const text = fs.readFileSync(path.join(KIT_DIR, 'config', f), 'utf8');
    assert.doesNotMatch(text, /\/Users\/|\/home\/[a-z]/, `${f}: an absolute home path`);
    assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/, `${f}: an e-mail address`);
    // A sign-in folder only through a variable: "~/.claude-<x>" or "~/.codex-<x>" style paths are personal.
    assert.doesNotMatch(text, /"(CLAUDE_CONFIG_DIR|CODEX_HOME|custom)": "~/, `${f}: a sign-in folder not named by a variable`);
  }
});

test('config/ranking.json has explicit non-empty model ids for every role chain', { skip }, () => {
  const ranking = JSON.parse(fs.readFileSync(path.join(KIT_DIR, 'config', 'ranking.json'), 'utf8'));
  assert.equal(ranking.ranking_id, rankingId(ranking));
  assert.equal(ranking.saved_orders, ranking.chains.length);
  assert.ok(ranking.chains.length >= 8, `expected 8 role chains, got ${ranking.chains.length}`);

  const byRole = new Map(ranking.chains.map((c) => [c.scope.role, c.entries]));
  for (const [role, entries] of byRole) {
    assert.ok(entries.length >= 2, `role ${role} must have fallback entries`);
    for (const e of entries) {
      assert.ok(typeof e.instance_id === 'string' && e.instance_id.length > 0, `blank instance_id in ${role}`);
      assert.ok(typeof e.model === 'string' && e.model.trim().length > 0, `blank model in ${role} for ${e.instance_id}`);
    }
  }
  assert.equal(byRole.get('developer')[0].instance_id, 'antigravity');
  assert.match(byRole.get('developer')[0].model, /^gemini-4-neon/);
  assert.equal(byRole.get('tester')[0].instance_id, 'antigravity');
  assert.match(byRole.get('tester')[0].model, /^gemini-4-neon/);
  assert.equal(byRole.get('reviewer')[0].instance_id, 'codex');
  assert.equal(byRole.get('reviewer')[0].model, 'gpt-6.3-astra');
  assert.match(byRole.get('reviewer')[1].instance_id, /^claude/); // a second Claude sign-in; its name is private
  assert.equal(byRole.get('reviewer')[1].model, 'claude-opus-5-5');
  assert.equal(byRole.get('ux_designer')[0].instance_id, 'codex');
  assert.equal(byRole.get('ux_designer')[0].model, 'gpt-6.3-astra');
  assert.equal(byRole.get('lead')[0].instance_id, 'opencode');
  assert.equal(byRole.get('writer')[0].instance_id, 'opencode');
});

/** A stand-in for the app: takes the accounts and the ranking, and answers from them. */
function fakeApp() {
  let savedRolesPayload = null;
  const workRoles = ['chat', 'developer', 'tester', 'architect', 'reviewer', 'writer', 'ux_designer', 'lead'];
  const fakeClient = {
    async call(method, params) {
      if (method === 'governance.dial.get') return { value: 75 };
      if (method === 'project.add') return { project_id: 'proj-1' };
      throw new Error(`unexpected call ${method}`);
    },
    async tryCall(method, params) {
      if (method === 'governance.tutorial.status') return { ok: true, result: { completed: true, version: 1 } };
      if (method === 'provider.roles.get') {
        return {
          ok: true,
          result: {
            revision: 1,
            suggested: [{ instance_id: 'claude-2' }, { instance_id: 'antigravity' }],
            roles: workRoles.map((id) => ({
              id,
              saved: savedRolesPayload !== null,
              entries: savedRolesPayload?.find((r) => r.role === id)?.entries || [],
            })),
          },
        };
      }
      if (method === 'provider.account.register') {
        return {
          ok: true,
          result: {
            driver: params.driver,
            vendor: params.driver,
            billing: 'subscription',
            account_folder: '/tmp/fake',
            models: params.models || [],
          },
        };
      }
      if (method === 'provider.roles.set') {
        savedRolesPayload = params.roles;
        // Verify unattended governance schema: only { role, entries: [{ instance_id, model }] }.
        for (const r of params.roles) {
          assert.deepEqual(Object.keys(r).sort(), ['entries', 'role']);
          for (const e of r.entries) {
            assert.deepEqual(Object.keys(e).sort(), ['instance_id', 'model']);
          }
        }
        return { ok: true, result: { revision: 2 } };
      }
      if (method === 'provider.account.setup.check') {
        return { ok: true, result: { ready: true, auth: { state: 'signed_in' }, binary: { program: '/usr/bin/true' } } };
      }
      if (method === 'provider.routing.simulate') {
        const alias = {
          orchestrator: 'chat',
          implementer: 'developer',
          debugger: 'developer',
          tester: 'tester',
          planner: 'architect',
          architect: 'architect',
          reviewer: 'reviewer',
          'tech-writer': 'writer',
          'ux-designer': 'ux_designer',
          researcher: 'lead',
          analyst: 'lead',
          triager: 'lead',
        };
        const wr = alias[params.role] || 'developer';
        const entries = savedRolesPayload.find((r) => r.role === wr)?.entries || [];
        return {
          ok: true,
          result: {
            chain_id: `desktop-${params.role}`,
            selected: entries[0],
            decisions: entries.map((e) => ({ instance_id: e.instance_id, model: e.model, eligible: true, exclusions: [] })),
          },
        };
      }
      return { ok: false, error: `unexpected ${method}` };
    },
  };
  return { client: fakeClient, saved: () => savedRolesPayload };
}

test('configure replays ranking.chains via provider.roles.set with explicit models and no problems', { skip }, async () => {
  const ranking = JSON.parse(fs.readFileSync(path.join(KIT_DIR, 'config', 'ranking.json'), 'utf8'));
  const roles = JSON.parse(fs.readFileSync(path.join(KIT_DIR, 'config', 'roles.json'), 'utf8'));
  const policy = { automation_level: 75 };

  const { client, saved } = fakeApp();
  const rec = await configure(client, {
    roles,
    ranking,
    policy,
    projectDir: '/tmp/fake-proj',
    appVersion: '0.1.65',
  });
  const savedRolesPayload = saved();

  assert.deepEqual(rec.problems, [], `expected zero problems, got: ${JSON.stringify(rec.problems)}`);
  assert.equal(rec.roles_ranking.source, 'ranking_chains');
  const devSaved = savedRolesPayload.find((r) => r.role === 'developer');
  assert.equal(devSaved.entries[0].instance_id, 'antigravity');
  assert.equal(devSaved.entries[0].model, 'gemini-4-neon-medium');
  const revSaved = savedRolesPayload.find((r) => r.role === 'reviewer');
  assert.equal(revSaved.entries[0].instance_id, 'codex');
  assert.equal(revSaved.entries[0].model, 'gpt-6.3-astra');
  const chatSaved = savedRolesPayload.find((r) => r.role === 'chat');
  assert.deepEqual(chatSaved.entries, [{ instance_id: roles.orchestrator.account, model: roles.orchestrator.model }]);
});

test('with every role on one model, a fallback account runs its named model, else its default', async () => {
  const file = JSON.parse(fs.readFileSync(path.join(KIT_DIR, 'config', 'ranking.json'), 'utf8'));
  const accounts = file.accounts.filter((a) => ['claude', 'claude-2', 'antigravity'].includes(a.account)).map((a) => (a.driver === 'claudeAgent' ? { ...a, fallback_model: 'claude-opus-5-5' } : a));
  const { client, saved } = fakeApp();
  const rec = await configure(client, { roles: { orchestrator: { account: 'claude-2', model: 'claude-opus-5-5' } }, ranking: { ...file, accounts }, policy: { automation_level: 75 }, projectDir: '/tmp/fake-proj', appVersion: '0.1.74', allRolesModel: true });
  assert.deepEqual(rec.problems, []);
  assert.deepEqual(saved().find((r) => r.role === 'reviewer').entries, [
    { instance_id: 'claude-2', model: 'claude-opus-5-5' },
    { instance_id: 'claude', model: 'claude-opus-5-5' },
    { instance_id: 'antigravity', model: '' },
  ]);
});
