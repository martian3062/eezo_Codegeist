import type {
  Assessment,
  AssessmentInput,
  Candidate,
  DecisionRule,
  Finding,
  Observation,
  Outcome,
  RuleMatch,
  Slice,
  ValidationRun,
} from './types';

// ---------------------------------------------------------------- helpers

export function sliceKey(slice: Slice): string {
  const entries = Object.entries(slice).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.length === 0 ? 'overall' : entries.map(([k, v]) => `${k}=${v}`).join('&');
}

export function describeSlice(slice: Slice): string {
  const parts: string[] = [];
  if (slice.scanner) parts.push(`Scanner ${slice.scanner}`);
  if (slice.stain) parts.push(`${slice.stain} stain`);
  for (const [k, v] of Object.entries(slice)) if (k !== 'scanner' && k !== 'stain') parts.push(`${k} ${v}`);
  return parts.length ? parts.join(' × ') : 'all cases';
}

export function validCounts(o: { detected: number; referencePositives: number }): boolean {
  return (
    Number.isSafeInteger(o.detected) &&
    Number.isSafeInteger(o.referencePositives) &&
    o.detected >= 0 &&
    o.referencePositives >= 0 &&
    o.detected <= o.referencePositives
  );
}

/** Integer comparison: detected / reference >= bp / 10000, with no rounding. Caller checks reference > 0. */
export function meetsBasisPoints(detected: number, reference: number, bp: number): boolean {
  return detected * 10000 >= bp * reference;
}

export function pct(detected: number, reference: number): string {
  if (reference <= 0) return 'n/a';
  // display only — never used for decisions
  return `${(Math.floor((detected * 1000) / reference) / 10).toFixed(1)}%`;
}

export function bpLabel(bp: number): string {
  return `${(bp / 100).toFixed(bp % 100 === 0 ? 0 : 2)}%`;
}

type Lookup =
  | { kind: 'found'; obs: Observation }
  | { kind: 'absent' }
  | { kind: 'conflict'; count: number };

export function findObservation(run: ValidationRun | undefined, metric: string, slice: Slice): Lookup {
  if (!run) return { kind: 'absent' };
  const key = sliceKey(slice);
  const hits = run.observations.filter((o) => o.metric === metric && sliceKey(o.slice) === key);
  if (hits.length === 0) return { kind: 'absent' };
  const first = hits[0];
  const differing = hits.some(
    (h) => h.detected !== first.detected || h.referencePositives !== first.referencePositives,
  );
  if (differing) return { kind: 'conflict', count: hits.length };
  return { kind: 'found', obs: first };
}

/** Deterministic, order-independent JSON for fingerprints. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

/** FNV-1a 64-bit. Identifies the inputs of an assessment; it does not prove metrics are truthful. */
export function fingerprintOf(value: unknown): string {
  const text = stableStringify(value);
  let h = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i));
    h = (h * prime) & mask;
  }
  return h.toString(16).padStart(16, '0');
}

// ---------------------------------------------------------------- rule matching

export function matchRule(rule: DecisionRule, c: Candidate): RuleMatch {
  const fields: RuleMatch['matchedFields'] = [];
  const w = rule.appliesWhen;
  if (w.modelFamily !== undefined) {
    fields.push({
      field: 'modelFamily',
      expected: w.modelFamily,
      actual: c.modelFamily,
      matched: c.modelFamily === undefined ? 'unknown' : c.modelFamily === w.modelFamily,
    });
  }
  if (w.preprocessing !== undefined) {
    fields.push({
      field: 'preprocessing',
      expected: w.preprocessing,
      actual: c.preprocessing?.join(', '),
      matched: c.preprocessing === undefined ? 'unknown' : c.preprocessing.includes(w.preprocessing),
    });
  }
  if (w.supportedScannersContain !== undefined) {
    fields.push({
      field: 'supportedScanners',
      expected: `contains ${w.supportedScannersContain}`,
      actual: c.supportedScanners?.join(', '),
      matched:
        c.supportedScanners === undefined ? 'unknown' : c.supportedScanners.includes(w.supportedScannersContain),
    });
  }
  let applies: RuleMatch['applies'];
  if (fields.some((f) => f.matched === false)) applies = false;
  else if (fields.some((f) => f.matched === 'unknown')) applies = 'unresolved';
  else applies = true;
  return { ruleId: rule.ruleId, revision: rule.revision, applies, matchedFields: fields };
}

// ---------------------------------------------------------------- checks

function g1ChangeScope(input: AssessmentInput): Finding {
  const { candidate: c, plan } = input;
  const base = {
    checkId: 'G1' as const,
    title: 'Change scope',
    expected: plan ? `Change type in plan ${plan.id} r${plan.revision}: ${plan.allowedChangeTypes.join(', ')}` : 'A versioned change plan',
    sources: plan ? [`plan:${plan.id}@${plan.revision}`] : [],
  };
  if (!plan) {
    return { ...base, status: 'missing', observed: 'No change plan linked', reasonCodes: ['MISSING_CHANGE_PLAN'], ownerRole: 'quality-reviewer', nextAction: 'Link the team’s versioned change plan.' };
  }
  if (!c.changeType || !c.modelFamily) {
    return { ...base, status: 'missing', observed: 'Declared modification not recorded', reasonCodes: ['MISSING_CHANGE_TYPE'], ownerRole: 'ml-lead', nextAction: 'Declare the modification type for this candidate.' };
  }
  if (plan.modelFamily !== c.modelFamily || !plan.allowedChangeTypes.includes(c.changeType)) {
    return {
      ...base,
      status: 'scope',
      observed: `${c.changeType} (${c.modelFamily})`,
      reasonCodes: ['OUTSIDE_CHANGE_PLAN'],
      ownerRole: 'quality-reviewer',
      nextAction: 'Route to quality and regulatory review. A qualified reviewer decides what action is required.',
    };
  }
  return { ...base, status: 'pass', observed: c.changeType, reasonCodes: ['IN_PLAN'], ownerRole: 'ml-lead' };
}

interface IdentityResult {
  finding: Finding;
  runBound: boolean; // run exists and belongs to the candidate artifact
  baselineComparable: boolean;
}

function g3ValidationIdentity(input: AssessmentInput): IdentityResult {
  const { candidate: c, run, baselineRun, policy } = input;
  const base = {
    checkId: 'G3' as const,
    title: 'Validation identity',
    expected: `Run names ${c.artifactId ?? 'the candidate artifact'}, ${policy.lockedEvaluationSet}, ${policy.protocol} and a baseline; totals consistent`,
    sources: run ? [`run:${run.runId}`] : [],
    ownerRole: 'validation-lead',
  };
  if (!run || !c.runId) {
    return { finding: { ...base, status: 'missing', observed: 'No validation run attached', reasonCodes: ['NO_RUN'], nextAction: 'Attach the candidate-specific validation run.' }, runBound: false, baselineComparable: false };
  }
  if (!c.artifactId) {
    return { finding: { ...base, status: 'missing', observed: 'Candidate artifact not declared', reasonCodes: ['NO_ARTIFACT'], nextAction: 'Record the candidate artifact ID.' }, runBound: false, baselineComparable: false };
  }
  const hold: string[] = [];
  if (run.artifactId !== c.artifactId) hold.push('ARTIFACT_MISMATCH');
  if (run.evaluationSet !== policy.lockedEvaluationSet) hold.push('EVAL_SET_MISMATCH');
  if (run.protocol !== policy.protocol) hold.push('PROTOCOL_MISMATCH');
  if (hold.length) {
    return {
      finding: {
        ...base,
        status: 'fail',
        observed: `Run ${run.runId} names ${run.artifactId}, ${run.evaluationSet}, ${run.protocol}`,
        reasonCodes: hold,
        nextAction: 'Attach a report produced for this exact artifact on the locked evaluation set.',
      },
      runBound: false,
      baselineComparable: false,
    };
  }

  const missing: string[] = [];
  const invalid = run.observations.filter((o) => !validCounts(o));
  if (invalid.length) missing.push('INVALID_COUNTS');
  const overall = findObservation(run, policy.metric, {});
  if (overall.kind !== 'found') missing.push('NO_OVERALL');
  else if (overall.obs.referencePositives === 0) missing.push('ZERO_DENOMINATOR');

  // totals consistency: standard scanner slices must sum to the overall count
  if (overall.kind === 'found') {
    const scanners = policy.standardScanners.map((s) => findObservation(run, policy.metric, { scanner: s }));
    if (scanners.every((s) => s.kind === 'found')) {
      const det = scanners.reduce((a, s) => a + (s.kind === 'found' ? s.obs.detected : 0), 0);
      const ref = scanners.reduce((a, s) => a + (s.kind === 'found' ? s.obs.referencePositives : 0), 0);
      if (det !== overall.obs.detected || ref !== overall.obs.referencePositives) hold.push('TOTALS_INCONSISTENT');
    }
  }

  let baselineComparable = false;
  const baselineId = c.baselineRunId ?? run.baselineRunId;
  if (!baselineId || !baselineRun || baselineRun.runId !== baselineId) missing.push('NO_BASELINE');
  else if (baselineRun.evaluationSet !== run.evaluationSet || baselineRun.protocol !== run.protocol) missing.push('BASELINE_NOT_COMPARABLE');
  else baselineComparable = true;

  if (hold.length) {
    return { finding: { ...base, status: 'fail', observed: 'Subgroup counts do not add up to the overall total', reasonCodes: hold, nextAction: 'Correct the run so subgroup totals reconcile.' }, runBound: true, baselineComparable };
  }
  if (missing.length) {
    return { finding: { ...base, status: 'missing', observed: `Run ${run.runId}: incomplete identity`, reasonCodes: missing, nextAction: 'Supply valid counts and a comparable baseline run.' }, runBound: true, baselineComparable };
  }
  return {
    finding: { ...base, status: 'pass', observed: `Run ${run.runId} · ${run.artifactId} · ${run.evaluationSet} · ${run.protocol} · baseline ${baselineId}`, reasonCodes: ['IDENTITY_OK'] },
    runBound: true,
    baselineComparable,
  };
}

function g2GeneralPerformance(input: AssessmentInput, identity: IdentityResult): Finding {
  const { run, baselineRun, policy } = input;
  const base = {
    checkId: 'G2' as const,
    title: 'General performance',
    expected: `Overall ≥ ${bpLabel(policy.overallMinimumBasisPoints)}, decline ≤ ${policy.maxOverallDeclineBasisPoints / 100} pp, each scanner ≥ ${bpLabel(policy.scannerMinimumBasisPoints)}`,
    sources: [run && `run:${run.runId}`, baselineRun && `run:${baselineRun.runId}`].filter(Boolean) as string[],
    ownerRole: 'ml-lead',
  };
  if (!identity.runBound || !identity.baselineComparable) {
    return { ...base, status: 'missing', observed: 'Comparison not valid until validation identity is resolved', reasonCodes: ['COMPARISON_INVALID'], nextAction: 'Resolve G3 first.' };
  }
  const cand = findObservation(run, policy.metric, {});
  const basel = findObservation(baselineRun, policy.metric, {});
  if (cand.kind !== 'found' || basel.kind !== 'found' || !validCounts(cand.obs) || !validCounts(basel.obs) || cand.obs.referencePositives === 0 || basel.obs.referencePositives === 0) {
    return { ...base, status: 'missing', observed: 'Overall counts missing or invalid', reasonCodes: ['NO_OVERALL'], nextAction: 'Supply overall counts for candidate and baseline.' };
  }
  const reasons: string[] = [];
  let missing = false;
  const cd = cand.obs.detected, cr = cand.obs.referencePositives, bd = basel.obs.detected, br = basel.obs.referencePositives;
  if (!meetsBasisPoints(cd, cr, policy.overallMinimumBasisPoints)) reasons.push('OVERALL_BELOW_MIN');
  // decline: cd/cr - bd/br >= -maxDecline/10000  ⇔  (cd*br - bd*cr)*10000 + maxDecline*cr*br >= 0
  if ((cd * br - bd * cr) * 10000 + policy.maxOverallDeclineBasisPoints * cr * br < 0) reasons.push('OVERALL_DECLINE');
  const scannerText: string[] = [];
  for (const s of policy.standardScanners) {
    const o = findObservation(run, policy.metric, { scanner: s });
    if (o.kind !== 'found' || !validCounts(o.obs) || o.obs.referencePositives === 0) {
      missing = true;
      reasons.push(`SCANNER_${s}_MISSING`);
      scannerText.push(`${s} missing`);
      continue;
    }
    scannerText.push(`${s} ${pct(o.obs.detected, o.obs.referencePositives)}`);
    if (!meetsBasisPoints(o.obs.detected, o.obs.referencePositives, policy.scannerMinimumBasisPoints)) reasons.push(`SCANNER_${s}_BELOW_MIN`);
  }
  const observed = `Overall ${pct(cd, cr)} (${cd}/${cr}) vs baseline ${pct(bd, br)}; ${scannerText.join(', ')}`;
  const failed = reasons.some((r) => !r.endsWith('_MISSING'));
  if (failed) return { ...base, status: 'fail', observed, reasonCodes: reasons, nextAction: 'Investigate the general performance regression.' };
  if (missing) return { ...base, status: 'missing', observed, reasonCodes: reasons, nextAction: 'Supply every standard scanner subgroup.' };
  return { ...base, status: 'pass', observed, reasonCodes: ['GENERAL_OK'] };
}

function g4Lineage(input: AssessmentInput): Finding {
  const { candidate: c, lineage, sourceAccess } = input;
  const base = {
    checkId: 'G4' as const,
    title: 'Data lineage',
    expected: `Lineage record for ${c.artifactId ?? 'the artifact'} with ${c.trainingDataset ?? 'declared training data'} and ${c.preprocessing?.join(', ') ?? 'declared preprocessing'}`,
    ownerRole: 'data-steward',
  };
  if (!c.lineageRef || !lineage) {
    return { ...base, sources: [], status: 'missing', observed: 'No lineage record linked', reasonCodes: ['NO_LINEAGE'], nextAction: 'Link the lineage record for this artifact.' };
  }
  if (sourceAccess?.[lineage.ref] === false) {
    return { ...base, sources: [], status: 'missing', observed: 'A required evidence source is not available to you', reasonCodes: ['SOURCE_INACCESSIBLE'], nextAction: 'Ask the evidence owner to confirm access.' };
  }
  const sources = [`lineage:${lineage.ref}`];
  if (lineage.artifactId !== c.artifactId) {
    return { ...base, sources, status: 'fail', observed: `Lineage names ${lineage.artifactId}`, reasonCodes: ['LINEAGE_ARTIFACT_CONFLICT'], nextAction: 'Resolve the conflicting lineage record.' };
  }
  if (!c.trainingDataset || !c.preprocessing) {
    return { ...base, sources, status: 'missing', observed: 'Candidate does not declare training data or preprocessing', reasonCodes: ['CANDIDATE_LINEAGE_UNDECLARED'], nextAction: 'Declare training data and preprocessing.' };
  }
  const sameData = lineage.trainingDataset === c.trainingDataset;
  const samePre = [...lineage.preprocessing].sort().join('|') === [...c.preprocessing].sort().join('|');
  if (!sameData || !samePre) {
    return { ...base, sources, status: 'fail', observed: `Lineage: ${lineage.trainingDataset}; ${lineage.preprocessing.join(', ')}`, reasonCodes: ['LINEAGE_VERSION_CONFLICT'], nextAction: 'Flag the conflicting versions to the data steward.' };
  }
  return { ...base, sources, status: 'pass', observed: `${lineage.trainingDataset}; ${lineage.preprocessing.join(', ')}`, reasonCodes: ['LINEAGE_OK'] };
}

function g5Rule(input: AssessmentInput, rule: DecisionRule, match: RuleMatch, identity: IdentityResult): Finding {
  const { run, sourceAccess } = input;
  const req = rule.requires;
  const sliceText = describeSlice(req.slice);
  const base = {
    checkId: 'G5' as const,
    subId: rule.ruleId,
    title: `Previous decision ${rule.ruleId} r${rule.revision}`,
    expected: `${sliceText} recall ≥ ${bpLabel(req.minimumBasisPoints)} with ≥ ${req.minimumReferencePositives} reference positives on ${req.evaluationSet}/${req.protocol}`,
    ownerRole: rule.ownerRole,
  };
  const decisionSource = rule.decisionIssueKey ?? rule.decisionRef;
  if (sourceAccess?.[decisionSource] === false) {
    // Withhold everything that would reveal the restricted decision: its id, revision and requirement.
    return {
      checkId: 'G5',
      title: 'Previous decision',
      expected: 'Withheld',
      ownerRole: 'quality-reviewer',
      sources: [],
      status: 'missing',
      observed: 'A required evidence source is not available to you',
      reasonCodes: ['SOURCE_INACCESSIBLE'],
      nextAction: 'Ask a project administrator to confirm access.',
    };
  }
  const sources = [`decision:${decisionSource}`, ...(run ? [`run:${run.runId}`] : [])];
  if (match.applies === 'unresolved') {
    const unknown = match.matchedFields.filter((f) => f.matched === 'unknown').map((f) => f.field);
    return { ...base, sources, status: 'missing', observed: `Cannot tell whether ${rule.ruleId} applies: ${unknown.join(', ')} not declared`, reasonCodes: ['APPLICABILITY_UNRESOLVED'], nextAction: `Declare ${unknown.join(', ')} for this candidate.` };
  }
  if (!identity.runBound || !run) {
    return { ...base, sources, status: 'missing', observed: 'No result bound to this candidate artifact', reasonCodes: ['EVIDENCE_NOT_BOUND'], nextAction: 'Attach a candidate-specific run.' };
  }
  if (run.evaluationSet !== req.evaluationSet || run.protocol !== req.protocol) {
    return { ...base, sources, status: 'missing', observed: `Run uses ${run.evaluationSet}/${run.protocol}`, reasonCodes: ['RULE_EVAL_MISMATCH'], nextAction: `Evaluate on ${req.evaluationSet}/${req.protocol}.` };
  }
  const look = findObservation(run, req.metric, req.slice);
  if (look.kind === 'conflict') {
    return { ...base, sources, status: 'missing', observed: `${look.count} conflicting results for ${sliceText}`, reasonCodes: ['DUPLICATE_CONFLICT'], nextAction: 'Review the duplicate observations and keep one.' };
  }
  if (look.kind === 'absent') {
    const dims = Object.entries(req.slice);
    const marginals = dims.length > 1 && dims.every(([k, v]) => findObservation(run, req.metric, { [k]: v }).kind === 'found');
    return {
      ...base,
      sources,
      status: 'missing',
      observed: marginals
        ? `Only separate ${dims.map(([k, v]) => describeSlice({ [k]: v })).join(' and ')} results. Neither answers the ${sliceText} concern.`
        : `No ${sliceText} result`,
      reasonCodes: marginals ? ['SLICE_MISSING', 'MARGINALS_DO_NOT_SUBSTITUTE'] : ['SLICE_MISSING'],
      nextAction: `Supply the combined ${sliceText} result for this run.`,
    };
  }
  const o = look.obs;
  if (!validCounts(o)) {
    return { ...base, sources, status: 'missing', observed: `Invalid counts ${o.detected}/${o.referencePositives}`, reasonCodes: ['INVALID_COUNTS'], nextAction: 'Correct the subgroup counts.' };
  }
  if (o.referencePositives === 0 || o.referencePositives < req.minimumReferencePositives) {
    return { ...base, sources, status: 'missing', observed: `${o.detected}/${o.referencePositives} (${pct(o.detected, o.referencePositives)}) — too few reference positives`, reasonCodes: ['INSUFFICIENT_SAMPLE'], nextAction: `Evaluate at least ${req.minimumReferencePositives} reference positives.` };
  }
  const observed = `${o.detected}/${o.referencePositives} (${pct(o.detected, o.referencePositives)})`;
  if (!meetsBasisPoints(o.detected, o.referencePositives, req.minimumBasisPoints)) {
    return { ...base, sources, status: 'fail', observed, reasonCodes: ['BELOW_THRESHOLD'], nextAction: 'Investigate the regression and attach a new candidate-specific report.' };
  }
  return { ...base, sources, status: 'pass', observed, reasonCodes: ['RULE_MET'] };
}

function g6Documentation(input: AssessmentInput): Finding {
  const { candidate: c, modelCard: card, run, sourceAccess } = input;
  const base = {
    checkId: 'G6' as const,
    title: 'Release documentation',
    expected: `Reviewed model card naming ${c.artifactId ?? 'the artifact'} and ${c.runId ?? 'the run'}, revised after the run`,
    ownerRole: 'ml-lead',
  };
  if (!c.modelCardRef || !card) {
    return { ...base, sources: [], status: 'missing', observed: 'No model card linked', reasonCodes: ['NO_MODEL_CARD'], nextAction: 'Link the model card.' };
  }
  if (sourceAccess?.[card.ref] === false) {
    return { ...base, sources: [], status: 'missing', observed: 'A required evidence source is not available to you', reasonCodes: ['SOURCE_INACCESSIBLE'], nextAction: 'Ask the evidence owner to confirm access.' };
  }
  const sources = [`card:${card.ref}`];
  const reasons: string[] = [];
  if (card.artifactId !== c.artifactId || card.runId !== c.runId) reasons.push('CARD_NAMES_OTHER_ARTIFACT');
  if (!card.reviewed) reasons.push('CARD_NOT_REVIEWED');
  if (run && Date.parse(card.revisedAt) <= Date.parse(run.completedAt)) reasons.push('CARD_PREDATES_RUN');
  if (reasons.length) {
    return { ...base, sources, status: 'missing', observed: `Card names ${card.artifactId} / ${card.runId}${card.reviewed ? '' : ', unreviewed'}`, reasonCodes: reasons, nextAction: 'Request an updated, reviewed model card.' };
  }
  return { ...base, sources, status: 'pass', observed: `Card names ${card.artifactId} / ${card.runId}, reviewed`, reasonCodes: ['CARD_OK'] };
}

// ---------------------------------------------------------------- main

export function decideOutcome(findings: Finding[]): Outcome {
  if (findings.some((f) => f.status === 'scope')) return 'SCOPE_REVIEW';
  if (findings.some((f) => f.status === 'fail')) return 'HOLD';
  if (findings.some((f) => f.status === 'missing')) return 'EVIDENCE_MISSING';
  return 'READY_FOR_HUMAN_REVIEW';
}

export function assessmentDependencies(input: AssessmentInput): Record<string, string | number> {
  const c = input.candidate;
  return {
    release: c.releaseKey,
    candidate: fingerprintOf(c),
    artifact: c.artifactId ?? '',
    run: input.run ? `${input.run.runId}@${input.run.version}` : '',
    baseline: input.baselineRun ? `${input.baselineRun.runId}@${input.baselineRun.version}` : '',
    lineage: input.lineage ? `${input.lineage.ref}@${input.lineage.version}` : '',
    modelCard: input.modelCard ? `${input.modelCard.ref}@${input.modelCard.version}` : '',
    policy: input.policy.revision,
    plan: input.plan ? `${input.plan.id}@${input.plan.revision}` : '',
    rules: input.rules
      .map((r) => `${r.ruleId}@${r.revision}:${r.state}`)
      .sort()
      .join(','),
  };
}

export function evaluate(input: AssessmentInput): Assessment {
  const excluded = new Set(input.simulateExcludeRules ?? []);
  const activeRules = input.rules.filter((r) => r.state === 'active' && !excluded.has(r.ruleId));

  const identity = g3ValidationIdentity(input);
  const ruleMatches = activeRules.map((r) => matchRule(r, input.candidate));
  const ruleFindings: Finding[] = [];
  activeRules.forEach((rule, i) => {
    if (ruleMatches[i].applies !== false) ruleFindings.push(g5Rule(input, rule, ruleMatches[i], identity));
  });
  if (ruleFindings.length === 0) {
    ruleFindings.push({
      checkId: 'G5',
      title: 'Previous decisions',
      status: 'pass',
      observed: `No active rule applies (${activeRules.length} checked)`,
      expected: 'Every active matching rule is met',
      reasonCodes: ['NO_MATCHING_RULE'],
      sources: [],
      ownerRole: 'quality-reviewer',
    });
  }

  const findings: Finding[] = [
    g1ChangeScope(input),
    g2GeneralPerformance(input, identity),
    identity.finding,
    g4Lineage(input),
    ...ruleFindings,
    g6Documentation(input),
  ];

  const overall = findObservation(input.run, input.policy.metric, {});
  const baseOverall = findObservation(input.baselineRun, input.policy.metric, {});
  const dependencies = assessmentDependencies(input);

  return {
    outcome: decideOutcome(findings),
    findings,
    ruleMatches,
    headline: {
      overall: overall.kind === 'found' ? { detected: overall.obs.detected, referencePositives: overall.obs.referencePositives } : undefined,
      baselineOverall: baseOverall.kind === 'found' ? { detected: baseOverall.obs.detected, referencePositives: baseOverall.obs.referencePositives } : undefined,
    },
    fingerprint: fingerprintOf(dependencies),
    dependencies,
    simulated: excluded.size > 0,
  };
}

/** The finding that determines the primary outcome — used for the headline and next action. */
export function primaryFinding(a: Assessment): Finding | undefined {
  const order: Finding['status'][] =
    a.outcome === 'SCOPE_REVIEW' ? ['scope'] : a.outcome === 'HOLD' ? ['fail'] : a.outcome === 'EVIDENCE_MISSING' ? ['missing'] : [];
  // Prefer previous-decision findings: they carry the team's recorded concern.
  const hits = a.findings.filter((f) => order.includes(f.status));
  return hits.find((f) => f.checkId === 'G5') ?? hits[0];
}

/** Which dependency keys changed between two assessments. */
export function changedDependencies(prev: Record<string, string | number>, next: Record<string, string | number>): string[] {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  return [...keys].filter((k) => prev[k] !== next[k]).sort();
}

export const OUTCOME_LABEL: Record<Outcome, string> = {
  SCOPE_REVIEW: 'Scope review',
  HOLD: 'Hold',
  EVIDENCE_MISSING: 'Evidence missing',
  READY_FOR_HUMAN_REVIEW: 'Ready for human review',
};
