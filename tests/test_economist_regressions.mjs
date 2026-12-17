import test from 'node:test';
import assert from 'node:assert/strict';
import { CircuitBreaker, modelBreakerKey } from '../core/runners/circuit-breaker.mjs';
import { scoreEconomistActions } from '../core/economist.mjs';

test('explicitSessionId + explicitFresh never returns an infeasible continue decision with Infinity cost', () => {
  const nowMs = Date.parse('2026-12-13T12:00:00Z');
  const finishedAt = new Date(nowMs - 30_000).toISOString();
  const candidate = {
    run_id: 'e'.repeat(32),
    session_id: 'exec-explicit-both',
    host_conversation_id: 'host-1',
    cwd: '/tmp/ws',
    cli: 'codex',
    model: 'codex/gpt-6.2-sol',
    state: 'finished',
    finished_at: finishedAt,
    result: { usage: { input_tokens: 10_000, cached_input_tokens: 0, output_tokens: 0 } },
  };
  const prior = {
    session_id: 'exec-explicit-both',
    mode: 'exec',
    host_conversation_id: 'host-1',
    cwd: '/tmp/ws',
    cli: 'codex',
    model: 'codex/gpt-6.2-sol',
    native_session_id: 'thr_explicit',
    codex_thread_id: 'thr_explicit',
    sandbox: 'workspace-write',
    turn_details: {
      1: {
        run_id: 'e'.repeat(32),
        host_conversation_id: 'host-1',
        usage: { input_tokens: 10_000, cached_input_tokens: 0, output_tokens: 0 },
      },
    },
  };

  const scored = scoreEconomistActions({
    goal: 'Test explicitSessionId and explicitFresh combined',
    explicitSessionId: true,
    explicitFresh: true,
    target: { cli: 'codex', model: 'codex/gpt-6.2-sol', effort: 'medium', tier: 'sonnet' },
    candidates: [candidate],
    priorsBySession: new Map([[candidate.session_id, prior]]),
    cfg: {},
    nowMs,
  });

  const winnerCandidate = scored.candidates.find((c) => c.action === scored.chosen_action);
  assert.equal(winnerCandidate?.feasible, true);
  assert.ok(Number.isFinite(scored.chosen_est_cost), `expected finite chosen_est_cost, got ${scored.chosen_est_cost}`);
  assert.ok(!(scored.chosen_action === 'continue' && scored.reason === 'explicit_fresh'));
});

test('Economist preserves resolved effort even outside the auto-effort profile', () => {
  const scored = scoreEconomistActions({
    goal: 'typo fix in README',
    access: 'inspect',
    target: {
      cli: 'codex',
      model: 'codex/gpt-6.3-astra',
      effort: 'low',
      tier: 'fable',
      fallbackModels: [],
    },
    candidates: [],
    priorsBySession: new Map(),
    cfg: {
      tiers: {
        sonnet: { exec_model: 'codex/gpt-6.3-astra', consult_model: 'codex/gpt-6.3-astra' },
      },
    },
    nowMs: Date.parse('2026-12-13T12:00:00Z'),
  });

  assert.equal(scored.selected_model, 'codex/gpt-6.3-astra');
  assert.equal(scored.selected_effort, 'low');
  const high = scoreEconomistActions({
    target: { model: 'step/step-5', tier: 'opus', effort: 'xhigh' },
    access: 'inspect', budget_pressure: true,
  });
  assert.equal(high.selected_effort, 'xhigh');
});

test('only a quota breaker can switch a fresh model and explicit pins prevent it', () => {
  const sharedBreaker = new CircuitBreaker({ failureThreshold: 1 });
  const model = 'codex/gpt-6.3-astra';
  const alt = 'claude/opus';
  const key = modelBreakerKey(model);
  const target = { model, tier: 'fable', effort: 'xhigh', fallbackModels: [alt] };
  const score = pins => scoreEconomistActions({ sharedBreaker, target, ...pins });
  sharedBreaker.recordFailure(key, 'connection reset');
  assert.equal(score({}).selected_model, model);
  sharedBreaker.recordQuotaLimit(key, '429 rate limit');
  const failover = score({});
  assert.equal(failover.reason, 'quota_breaker_failover');
  assert.equal(failover.selected_model, alt);
  assert.equal(failover.selected_tier, target.tier);
  assert.equal(failover.selected_effort, target.effort);
  for (const pin of [{ explicitModel: model }, { explicitFamily: 'neon' }, { explicitTier: 'fable' }]) {
    assert.equal(score(pin).selected_model, model);
  }
});
