import { describe, expect, it } from 'vitest';
import { evaluate, matchRule, meetsBasisPoints, primaryFinding, changedDependencies } from '../src/engine/evaluate';
import { deriveObservations, editCombinedSlice, sampleDataset, type SampleRelease } from '../src/engine/sample';
import type { AssessmentInput, DecisionRule, Finding } from '../src/engine/types';

function inputFor(key: SampleRelease['key'], mutate?: (r: SampleRelease, ds: ReturnType<typeof sampleDataset>) => void): AssessmentInput {
  const ds = sampleDataset();
  const rel = ds.releases.find((r) => r.key === key)!;
  const base = ds.releases.find((r) => r.key === 'BASE')!;
  mutate?.(rel, ds);
  rel.run.observations = deriveObservations(rel.spec);
  return {
    candidate: rel.candidate,
    run: rel.run,
    baselineRun: base.run,
    lineage: rel.lineage,
    modelCard: rel.modelCard,
    plan: ds.plan,
    policy: ds.policy,
    rules: [ds.rule],
  };
}

const g = (findings: Finding[], id: string) => findings.find((f) => f.checkId === id)!;

function supplyWeak(detected: number, referencePositives = 100) {
  return (r: SampleRelease) => {
    r.spec = editCombinedSlice(r.spec, { detected, referencePositives });
  };
}

describe('sample data reconciles with the plan', () => {
  it('both candidates find 920 of 1,000 nuclei with identical scanner scores', () => {
    const a = inputFor('A', supplyWeak(76));
    const b = inputFor('B');
    for (const i of [a, b]) {
      expect(evaluate(i).headline.overall).toEqual({ detected: 920, referencePositives: 1000 });
      const byScanner = (s: string) => i.run!.observations.find((o) => o.slice.scanner === s && !o.slice.stain)!;
      expect(byScanner('A').detected).toBe(460);
      expect(byScanner('B').detected).toBe(460);
    }
    expect(evaluate(a).headline.baselineOverall).toEqual({ detected: 900, referencePositives: 1000 });
  });
});

describe('the opening story', () => {
  it('v3.0 without the combined slice → Evidence missing; marginals cannot substitute', () => {
    const r = evaluate(inputFor('A'));
    expect(r.outcome).toBe('EVIDENCE_MISSING');
    const dec4 = g(r.findings, 'G5');
    expect(dec4.status).toBe('missing');
    expect(dec4.reasonCodes).toContain('MARGINALS_DO_NOT_SUBSTITUTE');
    expect(primaryFinding(r)?.subId).toBe('DEC-4');
  });

  it('v3.0 with 76/100 → Hold, only DEC-4 fails', () => {
    const r = evaluate(inputFor('A', supplyWeak(76)));
    expect(r.outcome).toBe('HOLD');
    expect(r.findings.filter((f) => f.status !== 'pass').map((f) => f.checkId)).toEqual(['G5']);
    expect(g(r.findings, 'G5').reasonCodes).toEqual(['BELOW_THRESHOLD']);
  });

  it('v3.1 with 90/100 → Ready for human review', () => {
    const r = evaluate(inputFor('B'));
    expect(r.findings.filter((f) => f.status !== 'pass')).toEqual([]);
    expect(r.outcome).toBe('READY_FOR_HUMAN_REVIEW');
  });

  it('v4.0 → Scope review regardless of its score', () => {
    const r = evaluate(inputFor('C'));
    expect(r.outcome).toBe('SCOPE_REVIEW');
    expect(g(r.findings, 'G1').status).toBe('scope');
    expect(g(r.findings, 'G5').status).toBe('pass');
  });
});

describe('acceptance tests', () => {
  it('84/100 fails, 85/100 passes at the inclusive threshold', () => {
    expect(evaluate(inputFor('A', supplyWeak(84))).outcome).toBe('HOLD');
    const r = evaluate(inputFor('A', supplyWeak(85)));
    expect(g(r.findings, 'G5').status).toBe('pass');
    expect(r.outcome).toBe('READY_FOR_HUMAN_REVIEW');
  });

  it('89/99 is insufficient evidence despite a high ratio', () => {
    const r = evaluate(inputFor('A', supplyWeak(89, 99)));
    expect(g(r.findings, 'G5').reasonCodes).toContain('INSUFFICIENT_SAMPLE');
    expect(r.outcome).toBe('EVIDENCE_MISSING');
  });

  it('removing only the combined subgroup on v3.1 → evidence missing', () => {
    const r = evaluate(inputFor('B', (rel) => (rel.spec = editCombinedSlice(rel.spec, null))));
    expect(r.outcome).toBe('EVIDENCE_MISSING');
    expect(g(r.findings, 'G5').reasonCodes).toContain('MARGINALS_DO_NOT_SUBSTITUTE');
  });

  it('a changed dataset with the same preprocessing still matches DEC-4', () => {
    const i = inputFor('B', (rel) => {
      rel.candidate.trainingDataset = 'TRAIN-2027-01-new';
      rel.lineage.trainingDataset = 'TRAIN-2027-01-new';
      rel.candidate.version = '9.9';
    });
    expect(matchRule(i.rules[0], i.candidate).applies).toBe(true);
    expect(evaluate(i).outcome).toBe('READY_FOR_HUMAN_REVIEW');
  });

  it('a rule does not apply when its preprocessing is gone', () => {
    const i = inputFor('A', (rel) => {
      rel.candidate.preprocessing = ['stain-norm-v3', 'tile-512'];
      rel.lineage.preprocessing = ['stain-norm-v3', 'tile-512'];
    });
    expect(matchRule(i.rules[0], i.candidate).applies).toBe(false);
    expect(g(evaluate(i).findings, 'G5').reasonCodes).toEqual(['NO_MATCHING_RULE']);
  });

  it('missing applicability fields leave the check unresolved', () => {
    const i = inputFor('B', (rel) => {
      delete rel.candidate.preprocessing;
    });
    const r = evaluate(i);
    expect(g(r.findings, 'G5').reasonCodes).toContain('APPLICABILITY_UNRESOLVED');
    expect(r.outcome).not.toBe('READY_FOR_HUMAN_REVIEW');
  });

  it('a passing v3.1 report attached to v3.0 prevents readiness', () => {
    const ds = sampleDataset();
    const i = inputFor('A');
    i.run = ds.releases.find((r) => r.key === 'B')!.run;
    const r = evaluate(i);
    expect(g(r.findings, 'G3').reasonCodes).toContain('ARTIFACT_MISMATCH');
    expect(g(r.findings, 'G5').reasonCodes).toContain('EVIDENCE_NOT_BOUND');
    expect(r.outcome).toBe('HOLD');
  });

  it('editing a rule after a green assessment changes the fingerprint (stale)', () => {
    const before = evaluate(inputFor('B'));
    const i = inputFor('B');
    i.rules = [{ ...i.rules[0], revision: 3, requires: { ...i.rules[0].requires, minimumBasisPoints: 9100 } }];
    const after = evaluate(i);
    expect(after.fingerprint).not.toBe(before.fingerprint);
    expect(changedDependencies(before.dependencies, after.dependencies)).toEqual(['rules']);
    expect(after.outcome).toBe('HOLD');
  });

  it('an inaccessible decision source yields a generic evidence gap', () => {
    const i = inputFor('B');
    i.sourceAccess = { 'DEC-4': false };
    const r = evaluate(i);
    const f = g(r.findings, 'G5');
    expect(f.reasonCodes).toEqual(['SOURCE_INACCESSIBLE']);
    expect(f.sources).toEqual([]);
    expect(JSON.stringify(f)).not.toMatch(/DEC-4|October|Scanner|weak/);
    expect(r.outcome).toBe('EVIDENCE_MISSING');
  });

  it('duplicate conflicting observations require review', () => {
    const i = inputFor('B');
    i.run!.observations.push({ metric: 'tumour_nucleus_recall', slice: { stain: 'weak', scanner: 'B' }, detected: 70, referencePositives: 100 });
    expect(g(evaluate(i).findings, 'G5').reasonCodes).toEqual(['DUPLICATE_CONFLICT']);
  });

  it('invalid counts (detected > reference) cannot pass', () => {
    const i = inputFor('B', supplyWeak(120, 100));
    const r = evaluate(i);
    expect(r.outcome).not.toBe('READY_FOR_HUMAN_REVIEW');
  });

  it('draft and retired rules are not applied; simulation excluding DEC-4 shows what would be missed', () => {
    const i = inputFor('A', supplyWeak(76));
    const sim = evaluate({ ...i, simulateExcludeRules: ['DEC-4'] });
    expect(sim.simulated).toBe(true);
    expect(sim.outcome).toBe('READY_FOR_HUMAN_REVIEW');
    expect(evaluate(i).outcome).toBe('HOLD');
    const retired: DecisionRule = { ...i.rules[0], state: 'retired' };
    expect(evaluate({ ...i, rules: [retired] }).outcome).toBe('READY_FOR_HUMAN_REVIEW');
  });

  it('a model card for an older artifact or with only a newer timestamp cannot clear G6', () => {
    const i = inputFor('B', (rel) => {
      rel.modelCard = { ...rel.modelCard!, artifactId: 'pathscore-3.0-build-17', runId: 'RUN-30', revisedAt: '2026-12-30T00:00:00.000Z' };
    });
    expect(g(evaluate(i).findings, 'G6').reasonCodes).toContain('CARD_NAMES_OTHER_ARTIFACT');
  });

  it('conflicting lineage holds the release', () => {
    const i = inputFor('B', (rel) => {
      rel.lineage.preprocessing = ['stain-norm-v1'];
    });
    expect(g(evaluate(i).findings, 'G4').status).toBe('fail');
  });
});

describe('integer arithmetic', () => {
  it('compares unrounded ratios', () => {
    expect(meetsBasisPoints(85, 100, 8500)).toBe(true);
    expect(meetsBasisPoints(84, 100, 8500)).toBe(false);
    expect(meetsBasisPoints(17, 20, 8500)).toBe(true);
    expect(meetsBasisPoints(16999, 20000, 8500)).toBe(false);
  });
});
