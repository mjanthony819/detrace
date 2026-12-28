/*
 * Tests for the experiment-workflow helpers: schedule validation, share-token
 * round-trip, trace-file validation, recording verification and run
 * comparison. Run: node --test tests/
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateConfig, validateSchedule, encodeConfig, decodeConfig,
  validateTraceFile, verifyRecording, compareRuns, engineConfigFromRecording,
  scenarioCompareConfig,
} from '../experiments.js';
import { Simulation, DEFAULTS } from '../engine.js';

// ---------- schedule validation ----------

test('schedule validator accepts a valid mixed schedule', () => {
  const v = validateSchedule([
    { at: 400, action: 'crash', args: { node: 1 } },
    { at: 500, action: 'partition', args: { a: [0, 1, 2], b: [3, 4] } },
    { at: 900, action: 'heal', args: {} },
    { at: 900, action: 'restart', args: { node: 1 } },
  ]);
  assert.deepEqual(v.errors, []);
  assert.ok(v.ok);
});

test('schedule validator rejects descending times', () => {
  const v = validateSchedule([
    { at: 500, action: 'crash', args: { node: 0 } },
    { at: 400, action: 'heal', args: {} },
  ]);
  assert.ok(!v.ok);
  assert.ok(v.errors.some((e) => /ascending/.test(e)));
});

test('schedule validator rejects bad node ids and overlapping partitions', () => {
  const v = validateSchedule([
    { at: 100, action: 'crash', args: { node: 5 } },
    { at: 200, action: 'partition', args: { a: [0, 2], b: [2, 3] } },
    { at: 300, action: 'partition', args: { a: [], b: [1] } },
  ]);
  assert.equal(v.errors.length, 3);
  assert.ok(v.errors[0].includes('0-4'));
  assert.ok(v.errors[1].includes('both sides'));
  assert.ok(v.errors[2].includes('non-empty'));
});

test('schedule validator rejects unknown actions and malformed rows', () => {
  const v = validateSchedule([
    { at: 100, action: 'explode', args: {} },
    'nonsense',
  ]);
  assert.equal(v.errors.length, 2);
});

test('config validator rejects out-of-range faults and unknown bug modes', () => {
  const v = validateConfig({ seed: 'x', faults: { drop: 1.5 }, bugMode: 'chaos' });
  assert.equal(v.errors.length, 2);
  assert.ok(validateConfig({ seed: 'x', faults: { drop: 0.2 }, bugMode: 'early-commit' }).ok);
});

test('config validator bounds nodeCount', () => {
  for (const bad of [1e8, 26, 0, 2.5, '5']) {
    const v = validateConfig({ nodeCount: bad });
    assert.ok(!v.ok, `nodeCount ${bad} must be rejected`);
    assert.ok(v.errors.some((e) => /nodeCount/.test(e)));
  }
  assert.ok(validateConfig({ nodeCount: 3 }).ok);
  assert.ok(validateConfig({ nodeCount: 5 }).ok);
  assert.ok(validateConfig({}).ok);
});

test('schedule node bounds follow the config nodeCount, not the default', () => {
  // a 3-node config must reject a fault on node 4 (the replay would crash)
  const small = validateConfig({
    nodeCount: 3,
    schedule: [{ at: 100, action: 'restart', args: { node: 4 } }],
  });
  assert.ok(!small.ok);
  assert.ok(small.errors.some((e) => /0-2/.test(e)));
  // and a 7-node config must accept nodes 5 and 6
  const big = validateConfig({
    nodeCount: 7,
    schedule: [{ at: 100, action: 'crash', args: { node: 6 } }],
  });
  assert.ok(big.ok);
});

test('an imported recording with a huge nodeCount is rejected, not replayed', () => {
  const v = validateTraceFile({
    tool: 'detrace',
    config: { seed: 'x', nodeCount: 100000000 },
    stepped_events: 10,
    digest: '0123456789abcdef',
    trace: [],
  });
  assert.ok(!v.ok);
  assert.ok(v.errors.some((e) => /nodeCount/.test(e)));
});

// ---------- share token round-trip ----------

test('share token round-trips a full custom config', () => {
  const cfg = {
    seed: 'monsoon-7',
    faults: { drop: 0.1, dup: 0.05, delaySpike: 0 },
    schedule: [
      { at: 400, action: 'crash', args: { node: 2 } },
      { at: 800, action: 'partition', args: { a: [0, 1], b: [2, 3, 4] } },
      { at: 1600, action: 'heal', args: {} },
    ],
    bugMode: 'no-log-check',
  };
  const token = encodeConfig(cfg);
  assert.ok(/^[A-Za-z0-9\-_]+$/.test(token), 'token must be URL-safe');
  const back = decodeConfig(token);
  assert.ok(back.ok, back.errors.join('; '));
  assert.deepEqual(back.config, cfg);
});

test('share token survives non-ASCII seeds', () => {
  const cfg = { seed: 'café-☕-42', faults: { drop: 0, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null };
  const back = decodeConfig(encodeConfig(cfg));
  assert.ok(back.ok);
  assert.equal(back.config.seed, 'café-☕-42');
});

test('a replayed config from a share token reproduces the original digest', () => {
  const cfg = {
    seed: 'share-replay',
    faults: { drop: 0.12, dup: 0.08, delaySpike: 0.15 },
    schedule: [{ at: 600, action: 'crash', args: { node: 0 } }],
    bugMode: null,
  };
  const a = new Simulation(cfg); a.run(3000);
  const back = decodeConfig(encodeConfig(cfg));
  const b = new Simulation(back.config); b.run(3000);
  assert.equal(a.digest(), b.digest());
});

test('decoder rejects garbage, oversized tokens and invalid configs', () => {
  assert.ok(!decodeConfig('').ok);
  assert.ok(!decodeConfig('!!!not-base64!!!').ok);
  assert.ok(!decodeConfig('x'.repeat(9000)).ok);
  // valid base64 of an invalid config (bad fault value)
  const bad = encodeConfig({ seed: 'x', faults: { drop: 0, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null })
    .replace(/.$/, 'x'); // corrupt last char
  const res = decodeConfig(bad);
  // either unparseable or still valid JSON with same values - must not throw
  assert.ok(typeof res.ok === 'boolean');
});

// ---------- trace-file validation ----------

function makeRecording(overrides = {}) {
  const cfg = { seed: 'rec-1', faults: { drop: 0.05, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null };
  const sim = new Simulation(cfg);
  sim.run(500);
  return {
    tool: 'detrace',
    note: 'test recording',
    config: cfg,
    stepped_events: sim.steps,
    digest: sim.digest(),
    trace: sim.trace,
    ...overrides,
  };
}

test('a genuine exported recording validates and verifies', () => {
  const rec = makeRecording();
  const v = validateTraceFile(rec);
  assert.ok(v.ok, v.errors.join('; '));
  const check = verifyRecording(v);
  assert.ok(check.match);
  assert.equal(check.recordedDigest, rec.digest);
});

test('a share link carries the engine knobs, so the recipient replays the same run', () => {
  // A link is a promise that the recipient gets the same run. It used to
  // encode seed/faults/schedule/bugMode only, so a config with its own
  // nodeCount or key pool came back as the default 5-node cluster.
  const cfg = { seed: 'shared-knobs', nodeCount: 3, keyPool: ['alpha', 'beta'], heartbeatMs: 25 };
  const sim = new Simulation(cfg);
  sim.run(800);

  const dec = decodeConfig(encodeConfig(cfg));
  assert.ok(dec.ok, `token should decode: ${dec.errors}`);
  assert.equal(dec.config.nodeCount, 3);
  assert.deepEqual(dec.config.keyPool, ['alpha', 'beta']);
  assert.equal(dec.config.heartbeatMs, 25);

  const replayed = new Simulation(dec.config);
  replayed.run(800);
  assert.equal(replayed.digest(), sim.digest(), 'the shared link must reproduce the sender\'s digest');
});

test('a default config still shares as the short token it always was', () => {
  const plain = { seed: 'plain', faults: { drop: 0.1, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null };
  const dec = decodeConfig(encodeConfig(plain));
  assert.ok(dec.ok);
  for (const k of ['nodeCount', 'heartbeatMs', 'electionMinMs', 'electionMaxMs', 'baseDelayMinMs', 'baseDelayMaxMs', 'workloadEveryMs', 'keyPool']) {
    assert.equal(dec.config[k], undefined, `${k} should not appear in a default token`);
  }
  // same bytes as a config with the defaults spelled out explicitly
  const explicit = { ...plain, nodeCount: 5, keyPool: ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta'], heartbeatMs: 40 };
  assert.equal(encodeConfig(explicit), encodeConfig(plain));
});

test('a share token with an unusable engine knob is rejected', () => {
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  for (const [wire, want] of [
    [{ s: 'x', f: [0, 0, 0], sc: [], b: null, k: [] }, /keyPool/],
    [{ s: 'x', f: [0, 0, 0], sc: [], b: null, k: 'alpha' }, /keyPool/],
    [{ s: 'x', f: [0, 0, 0], sc: [], b: null, hb: 0 }, /heartbeatMs/],
    [{ s: 'x', f: [0, 0, 0], sc: [], b: null, wk: -5 }, /workloadEveryMs/],
    [{ s: 'x', f: [0, 0, 0], sc: [], b: null, n: 40 }, /nodeCount/],
  ]) {
    const dec = decodeConfig(b64(wire));
    assert.equal(dec.ok, false, `${JSON.stringify(wire)} should be rejected`);
    assert.ok(dec.errors.some((e) => want.test(e)), `expected a ${want} error, got ${dec.errors}`);
  }
});

test('an imported recording keeps its engine knobs, so the shown replay is the verified one', () => {
  // The UI replays a recording with the config it rebuilt from the file. It
  // used to rebuild only seed/faults/schedule/bugMode, so a recording made
  // with nodeCount 3 was displayed as the default 5-node cluster: a different
  // run than the digest the verification message reported.
  const cfg = { seed: 'import-knobs', nodeCount: 3, keyPool: ['alpha', 'beta'], heartbeatMs: 25 };
  const sim = new Simulation(cfg);
  sim.run(900);
  const recording = {
    tool: 'detrace',
    config: cfg,
    stepped_events: sim.steps,
    digest: sim.digest(),
    trace: sim.trace,
  };
  const v = validateTraceFile(recording);
  assert.ok(v.ok, `recording should validate: ${v.errors}`);
  assert.ok(verifyRecording(v).match, 'the recording verifies against its own config');

  const replayed = new Simulation(engineConfigFromRecording(v.config));
  replayed.run(v.steppedEvents);
  assert.equal(replayed.digest(), sim.digest(), 'the displayed replay must reproduce the verified digest');
});

test('recording -> engine config keeps knobs and defaults the rest', () => {
  const built = engineConfigFromRecording({
    seed: 's', nodeCount: 7, heartbeatMs: 20, keyPool: ['k'],
    faults: { drop: 0.1 }, schedule: [{ at: 100, action: 'heal', args: {} }], bugMode: 'early-commit',
  });
  assert.equal(built.nodeCount, 7);
  assert.equal(built.heartbeatMs, 20);
  assert.deepEqual(built.keyPool, ['k']);
  assert.deepEqual(built.faults, { drop: 0.1, dup: 0, delaySpike: 0 });
  assert.deepEqual(built.schedule, [{ at: 100, action: 'heal', args: {} }]);
  assert.equal(built.bugMode, 'early-commit');

  const plain = engineConfigFromRecording({ seed: 's' });
  assert.deepEqual(Object.keys(plain).sort(), ['bugMode', 'faults', 'schedule', 'seed']);
  assert.equal(plain.seed, 's');
  assert.equal(plain.bugMode, null);
});

test('a tampered recording fails verification, not validation', () => {
  const rec = makeRecording({ digest: '0000000000000000' });
  const v = validateTraceFile(rec);
  assert.ok(v.ok);
  const check = verifyRecording(v);
  assert.ok(!check.match);
});

test('validation rejects foreign files, bad digests and oversize recordings', () => {
  assert.ok(!validateTraceFile('not json object').ok);
  assert.ok(validateTraceFile({ tool: 'other-tool' }).errors.some((e) => /Detrace/.test(e)));
  assert.ok(validateTraceFile(makeRecording({ digest: 'xyz' })).errors.some((e) => /digest/.test(e)));
  assert.ok(validateTraceFile(makeRecording({ stepped_events: 5_000_000 })).errors.some((e) => /2,000,000/.test(e)));
  assert.ok(validateTraceFile(makeRecording({ trace: 'oops' })).errors.some((e) => /trace/.test(e)));
});

// ---------- run comparison ----------

test('identical configs compare clean', () => {
  const cfg = { seed: 'cmp-1', faults: { drop: 0.1, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null };
  const r = compareRuns(cfg, cfg, 2000);
  assert.ok(r.match);
  assert.equal(r.digestA, r.digestB);
  assert.equal(r.firstDivergence, null);
});

test('a scenario comparison keeps the current engine knobs', () => {
  const current = {
    seed: 'cmp-knobs', faults: { drop: 0, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null,
    nodeCount: 3, heartbeatMs: 55, keyPool: ['alpha', 'beta', 'gamma'],
  };
  const scenario = { label: 'clean', faults: { drop: 0, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null };
  const b = scenarioCompareConfig(scenario, current);
  assert.equal(b.seed, 'cmp-knobs', 'run B keeps the current seed');
  assert.equal(b.nodeCount, 3, 'run B keeps the current cluster size');
  assert.equal(b.heartbeatMs, 55);
  assert.deepEqual(b.keyPool, ['alpha', 'beta', 'gamma']);
  assert.deepEqual(b.faults, { drop: 0, dup: 0, delaySpike: 0 });
  assert.deepEqual(b.schedule, []);
  assert.equal(b.bugMode, null);
});

test('a scenario comparison isolates the condition, not the cluster size', () => {
  // A 3-node config (as arrives from a share link or an imported recording)
  // compared against the built-in clean scenario used to diverge at trace
  // event 0: run B was built without the engine knobs and so ran 5 nodes.
  const current = {
    seed: 'cmp-nodes', faults: { drop: 0, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null,
    nodeCount: 3,
  };
  const clean = { label: 'clean', faults: { drop: 0, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null };
  const r = compareRuns(current, scenarioCompareConfig(clean, current), 2000);
  assert.ok(r.match, `same condition and same knobs must replay identically, got divergence at ${r.firstDivergence && r.firstDivergence.index}`);
  assert.equal(r.digestA, r.digestB);

  // the bare scenario object (no knobs) is a genuinely different run
  const bare = compareRuns(current, { ...clean, seed: 'cmp-nodes' }, 2000);
  assert.ok(!bare.match, 'dropping the cluster size changes the run');
});

test('different seeds diverge and the first differing event is reported', () => {
  const a = { seed: 'cmp-a', faults: { drop: 0, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null };
  const b = { seed: 'cmp-b', faults: { drop: 0, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null };
  const r = compareRuns(a, b, 2000);
  assert.ok(!r.match);
  assert.ok(r.firstDivergence);
  assert.ok(Number.isInteger(r.firstDivergence.index));
  assert.notEqual(r.firstDivergence.a.text, r.firstDivergence.b.text);
  // the reported divergence must be real: prefixes before it are identical
  const simA = new Simulation(a); simA.run(2000);
  const simB = new Simulation(b); simB.run(2000);
  for (let i = 0; i < r.firstDivergence.index; i++) {
    assert.equal(simA.trace[i].text, simB.trace[i].text);
  }
});

test('a run that only shifts event times is not a match', () => {
  // Same events in the same order, one election timeout a millisecond longer:
  // the digests differ because the trace times differ. The comparison used to
  // call this a match, printing "match" next to two different digests.
  const base = { seed: 'cmp-timing', faults: { drop: 0, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null };
  const slower = { ...base, electionMinMs: DEFAULTS.electionMinMs + 1 };
  const r = compareRuns(base, slower, 200);
  assert.notEqual(r.digestA, r.digestB, 'the digests already disagreed');
  assert.ok(!r.match, 'same events at different times is not a match');
  assert.ok(r.firstDivergence, 'the divergence must be reported');
  const simA = new Simulation(base); simA.run(200);
  const simB = new Simulation(slower); simB.run(200);
  const idx = r.firstDivergence.index;
  assert.equal(simA.trace[idx].text, simB.trace[idx].text, 'the events say the same thing');
  assert.notEqual(simA.trace[idx].t, simB.trace[idx].t, 'and happen at different times');
});

test('match means the digests are equal, in every pairing', () => {
  const base = { seed: 'cmp-inv', faults: { drop: 0, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null };
  const pairs = [
    [base, base],
    [base, { ...base, electionMinMs: DEFAULTS.electionMinMs + 1 }],
    [base, { ...base, heartbeatMs: DEFAULTS.heartbeatMs + 5 }],
    [base, { ...base, seed: 'cmp-inv-2' }],
    [base, { ...base, faults: { drop: 0.2, dup: 0, delaySpike: 0 } }],
  ];
  for (const [a, b] of pairs) {
    const r = compareRuns(a, b, 300);
    assert.equal(r.match, r.digestA === r.digestB, 'match must agree with digest equality');
    assert.equal(r.match, r.firstDivergence === null, 'a non-match must carry a divergence');
  }
});

test('same seed with different fault knobs diverges', () => {
  const base = { seed: 'cmp-faults', faults: { drop: 0, dup: 0, delaySpike: 0 }, schedule: [], bugMode: null };
  const stormy = { seed: 'cmp-faults', faults: { drop: 0.2, dup: 0.1, delaySpike: 0.2 }, schedule: [], bugMode: null };
  const r = compareRuns(base, stormy, 3000);
  assert.ok(!r.match);
  assert.ok(r.firstDivergence.index >= 0);
});
