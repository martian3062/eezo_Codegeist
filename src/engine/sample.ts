// Synthetic demonstration data. All cases, figures, thresholds, people and decisions are fictional.
//
// Locked evaluation set LOCK-07: 500 reference positives per scanner (A, B); 100 of Scanner B's are weak-stain.
//                    Scanner A    Scanner B (weak + other)    Overall
//   Baseline v2.9    450/500      450/500  (90 + 360)         900/1000
//   Candidate v3.0   460/500      460/500  (76 + 384)         920/1000
//   Candidate v3.1   460/500      460/500  (90 + 370)         920/1000
//   Candidate v4.0   470/500      470/500  (92 + 378)         940/1000

import type {
  Candidate,
  ChangePlan,
  DecisionRule,
  LineageRecord,
  ModelCard,
  Observation,
  ReleasePolicy,
  ValidationRun,
} from './types';

export const METRIC = 'tumour_nucleus_recall';

export interface SampleRelease {
  key: 'BASE' | 'A' | 'B' | 'C';
  summary: string;
  description: string;
  candidate: Candidate;
  spec: SyntheticSpec;
  run: ValidationRun;
  lineage: LineageRecord;
  modelCard?: ModelCard;
}

export interface SampleDataset {
  policy: ReleasePolicy;
  plan: ChangePlan;
  rule: DecisionRule;
  releases: SampleRelease[];
}

const o = (slice: Observation['slice'], detected: number, referencePositives: number): Observation => ({
  metric: METRIC,
  slice,
  detected,
  referencePositives,
});

export interface Cell { detected: number; referencePositives: number }
/** The synthetic truth behind a run: four disjoint cells. Reported slices are derived from them. */
export interface SyntheticSpec {
  cells: { A: { weak: Cell; other: Cell }; B: { weak: Cell; other: Cell } };
  reportCombined: boolean; // whether the Scanner B × weak slice appears in the report
}

const cell = (detected: number, referencePositives: number): Cell => ({ detected, referencePositives });

export function makeSpec(aWeak: number, aOther: number, bWeak: number, bOther: number, reportCombined = true): SyntheticSpec {
  return {
    cells: { A: { weak: cell(aWeak, 100), other: cell(aOther, 400) }, B: { weak: cell(bWeak, 100), other: cell(bOther, 400) } },
    reportCombined,
  };
}

const add = (x: Cell, y: Cell): Cell => ({ detected: x.detected + y.detected, referencePositives: x.referencePositives + y.referencePositives });

/** Derive reported observations so every total reconciles with its parts. */
export function deriveObservations(spec: SyntheticSpec): Observation[] {
  const { A, B } = spec.cells;
  const sa = add(A.weak, A.other);
  const sb = add(B.weak, B.other);
  const all = add(sa, sb);
  const weak = add(A.weak, B.weak);
  const obs: Observation[] = [
    o({}, all.detected, all.referencePositives),
    o({ scanner: 'A' }, sa.detected, sa.referencePositives),
    o({ scanner: 'B' }, sb.detected, sb.referencePositives),
    // the stain marginal across both scanners — reported, but it cannot answer a Scanner B × weak concern
    o({ stain: 'weak' }, weak.detected, weak.referencePositives),
  ];
  if (spec.reportCombined) obs.push(o({ scanner: 'B', stain: 'weak' }, B.weak.detected, B.weak.referencePositives));
  return obs;
}

/** Synthetic editor: supply (or withdraw) the Scanner B × weak result. Scanner A and Scanner B "other" stay fixed. */
export function editCombinedSlice(spec: SyntheticSpec, value: Cell | null): SyntheticSpec {
  if (value === null) return { ...spec, reportCombined: false };
  return { cells: { ...spec.cells, B: { ...spec.cells.B, weak: { ...value } } }, reportCombined: true };
}

export function samplePolicy(): ReleasePolicy {
  return {
    revision: 1,
    metric: METRIC,
    lockedEvaluationSet: 'LOCK-07',
    protocol: 'EVAL-2',
    overallMinimumBasisPoints: 8800,
    maxOverallDeclineBasisPoints: 200,
    scannerMinimumBasisPoints: 8000,
    standardScanners: ['A', 'B'],
  };
}

export function samplePlan(): ChangePlan {
  return {
    id: 'PCCP-1',
    revision: 3,
    modelFamily: 'PathScore',
    allowedChangeTypes: ['bounded-retrain', 'threshold-recalibration'],
  };
}

export function sampleRule(): DecisionRule {
  return {
    ruleId: 'DEC-4',
    revision: 2,
    state: 'active',
    appliesWhen: { modelFamily: 'PathScore', preprocessing: 'stain-norm-v2', supportedScannersContain: 'B' },
    requires: {
      metric: METRIC,
      slice: { scanner: 'B', stain: 'weak' },
      minimumBasisPoints: 8500,
      minimumReferencePositives: 100,
      evaluationSet: 'LOCK-07',
      protocol: 'EVAL-2',
    },
    ownerRole: 'validation-lead',
    decisionRef: 'DEC-4',
    rationale:
      'October review: the stain-norm-v2 configuration missed tumour nuclei on weakly stained Scanner B slides. Any PathScore release that keeps this step must show the combined subgroup.',
    updatedBy: 'Synthetic reviewer',
    updatedAt: '2026-10-14T10:00:00.000Z',
  };
}

const PRE = ['stain-norm-v2', 'tile-512'];

export function sampleDataset(): SampleDataset {
  const base: SampleRelease = {
    key: 'BASE',
    summary: '[eezo sample] BASE · PathScore v2.9 (locked baseline)',
    description: 'Locked baseline. Overall recall 900/1,000 on LOCK-07. Synthetic data.',
    candidate: {
      releaseKey: 'BASE', label: 'PathScore v2.9', modelFamily: 'PathScore', version: '2.9',
      artifactId: 'pathscore-2.9-build-31', changeType: 'bounded-retrain', trainingDataset: 'TRAIN-2026-06',
      preprocessing: PRE, supportedScanners: ['A', 'B'], runId: 'RUN-29', lineageRef: 'LIN-29', baselineRunId: 'RUN-29',
    },
    spec: makeSpec(92, 358, 90, 360),
    run: { runId: 'RUN-29', artifactId: 'pathscore-2.9-build-31', evaluationSet: 'LOCK-07', protocol: 'EVAL-2', completedAt: '2026-07-02T09:00:00.000Z', observations: [], version: 1 },
    lineage: { ref: 'LIN-29', artifactId: 'pathscore-2.9-build-31', trainingDataset: 'TRAIN-2026-06', preprocessing: PRE, version: 1 },
  };
  const a: SampleRelease = {
    key: 'A',
    summary: '[eezo sample] A · PathScore v3.0 (new training data)',
    description: 'Retrained on TRAIN-2026-11. Stain normalization v2 unchanged. Overall recall 920/1,000. Synthetic data.',
    candidate: {
      releaseKey: 'A', label: 'PathScore v3.0', modelFamily: 'PathScore', version: '3.0',
      artifactId: 'pathscore-3.0-build-17', changeType: 'bounded-retrain', trainingDataset: 'TRAIN-2026-11',
      preprocessing: PRE, supportedScanners: ['A', 'B'], runId: 'RUN-30', lineageRef: 'LIN-30', modelCardRef: 'MC-30', baselineRunId: 'RUN-29',
    },
    // Starts without the combined Scanner B × weak result: eezo asks for it.
    spec: makeSpec(94, 366, 76, 384, false),
    run: { runId: 'RUN-30', artifactId: 'pathscore-3.0-build-17', evaluationSet: 'LOCK-07', protocol: 'EVAL-2', completedAt: '2026-12-01T09:00:00.000Z', observations: [], version: 1 },
    lineage: { ref: 'LIN-30', artifactId: 'pathscore-3.0-build-17', trainingDataset: 'TRAIN-2026-11', preprocessing: PRE, version: 1 },
    modelCard: { ref: 'MC-30', artifactId: 'pathscore-3.0-build-17', runId: 'RUN-30', reviewed: true, revisedAt: '2026-12-03T12:00:00.000Z', version: 1 },
  };
  const b: SampleRelease = {
    key: 'B',
    summary: '[eezo sample] B · PathScore v3.1 (corrected training mix)',
    description: 'Corrected training mix TRAIN-2026-12-balanced. Same stain normalization and locked evaluation protocol. Overall recall 920/1,000. Synthetic data.',
    candidate: {
      releaseKey: 'B', label: 'PathScore v3.1', modelFamily: 'PathScore', version: '3.1',
      artifactId: 'pathscore-3.1-build-04', changeType: 'bounded-retrain', trainingDataset: 'TRAIN-2026-12-balanced',
      preprocessing: PRE, supportedScanners: ['A', 'B'], runId: 'RUN-31', lineageRef: 'LIN-31', modelCardRef: 'MC-31', baselineRunId: 'RUN-29',
    },
    spec: makeSpec(94, 366, 90, 370),
    run: { runId: 'RUN-31', artifactId: 'pathscore-3.1-build-04', evaluationSet: 'LOCK-07', protocol: 'EVAL-2', completedAt: '2026-12-10T09:00:00.000Z', observations: [], version: 1 },
    lineage: { ref: 'LIN-31', artifactId: 'pathscore-3.1-build-04', trainingDataset: 'TRAIN-2026-12-balanced', preprocessing: PRE, version: 1 },
    modelCard: { ref: 'MC-31', artifactId: 'pathscore-3.1-build-04', runId: 'RUN-31', reviewed: true, revisedAt: '2026-12-12T12:00:00.000Z', version: 1 },
  };
  const c: SampleRelease = {
    key: 'C',
    summary: '[eezo sample] C · PathScore v4.0 (new architecture)',
    description: 'New transformer architecture — outside the example change plan. Overall recall 940/1,000. Synthetic data.',
    candidate: {
      releaseKey: 'C', label: 'PathScore v4.0', modelFamily: 'PathScore', version: '4.0',
      artifactId: 'pathscore-4.0-build-02', changeType: 'new-architecture', trainingDataset: 'TRAIN-2026-12-balanced',
      preprocessing: PRE, supportedScanners: ['A', 'B'], runId: 'RUN-40', lineageRef: 'LIN-40', modelCardRef: 'MC-40', baselineRunId: 'RUN-29',
    },
    spec: makeSpec(95, 375, 92, 378),
    run: { runId: 'RUN-40', artifactId: 'pathscore-4.0-build-02', evaluationSet: 'LOCK-07', protocol: 'EVAL-2', completedAt: '2026-12-15T09:00:00.000Z', observations: [], version: 1 },
    lineage: { ref: 'LIN-40', artifactId: 'pathscore-4.0-build-02', trainingDataset: 'TRAIN-2026-12-balanced', preprocessing: PRE, version: 1 },
    modelCard: { ref: 'MC-40', artifactId: 'pathscore-4.0-build-02', runId: 'RUN-40', reviewed: true, revisedAt: '2026-12-16T12:00:00.000Z', version: 1 },
  };
  const releases = [base, a, b, c];
  for (const r of releases) r.run.observations = deriveObservations(r.spec);
  return { policy: samplePolicy(), plan: samplePlan(), rule: sampleRule(), releases };
}

