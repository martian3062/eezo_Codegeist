import {
  OUTCOME_LABEL,
  changedDependencies,
  describeSlice,
  bpLabel,
  evaluate,
  findObservation,
  primaryFinding,
} from '../engine/evaluate';
import { ROLE_LABEL, rulePreview } from '../engine/labels';
import { METRIC, deriveObservations, editCombinedSlice, sampleDataset, type SampleRelease } from '../engine/sample';
import type { Assessment, AssessmentInput, DecisionRule, Finding, SourceAccess, ValidationRun } from '../engine/types';
import { JiraError, canRead, createIssue, getIssue, hasProjectPermission, linkIssues, myself, pickIssueTypeId } from './jira';
import { store, type ProjectConfig, type ReleaseState, type SavedAssessment } from './store';

export class UserError extends Error {}

export { ROLE_LABEL, rulePreview };

const RELEASE_KEYS: SampleRelease['key'][] = ['BASE', 'A', 'B', 'C'];

// ------------------------------------------------------------------ context

export interface Ctx {
  accountId: string;
  issueId?: string;
  issueKey?: string;
  projectId: string;
  projectKey?: string;
  cloudId?: string;
}

// ------------------------------------------------------------------ assessment inputs

async function loadReleases(pid: string): Promise<ReleaseState[]> {
  const all = await Promise.all(RELEASE_KEYS.map((k) => store.getRelease(pid, k)));
  return all.filter(Boolean) as ReleaseState[];
}

/** Resolve the run attached to a candidate: normally its own, or another release's run attached for testing. */
function resolveRun(rel: ReleaseState, releases: ReleaseState[]): ValidationRun | undefined {
  if (!rel.candidate.runId) return undefined;
  return releases.find((r) => r.run.runId === rel.candidate.runId)?.run;
}

async function sourceAccessFor(rel: ReleaseState, rules: DecisionRule[]): Promise<SourceAccess> {
  const refs = new Set<string>();
  for (const r of rules) if (r.state === 'active' && r.decisionIssueKey) refs.add(r.decisionIssueKey);
  if (rel.modelCard?.ref) refs.add(rel.modelCard.ref);
  const entries = await Promise.all([...refs].map(async (ref) => [ref, await canRead(ref)] as const));
  return Object.fromEntries(entries);
}

async function buildInput(pid: string, rel: ReleaseState, opts: { checkAccess: boolean } = { checkAccess: true }) {
  const [config, register, releases] = await Promise.all([store.getConfig(pid), store.getRules(pid), loadReleases(pid)]);
  if (!config) throw new UserError('eezo is not set up in this project yet.');
  const base = releases.find((r) => r.key === 'BASE');
  const sourceAccess = opts.checkAccess ? await sourceAccessFor(rel, register.rules) : undefined;
  const input: AssessmentInput = {
    candidate: rel.candidate,
    run: resolveRun(rel, releases),
    baselineRun: base?.run,
    lineage: rel.lineage,
    modelCard: rel.modelCard,
    plan: config.plan,
    policy: config.policy,
    rules: register.rules,
    sourceAccess,
  };
  return { input, config, register, releases };
}

function toSaved(rel: ReleaseState, a: Assessment, actor: string, run?: ValidationRun): SavedAssessment {
  const combined = run ? findObservation(run, METRIC, { scanner: 'B', stain: 'weak' }) : undefined;
  return {
    id: `${rel.key}-${Date.now()}`,
    releaseKey: rel.key,
    at: new Date().toISOString(),
    actor,
    outcome: a.outcome,
    fingerprint: a.fingerprint,
    dependencies: a.dependencies,
    findings: a.findings,
    ruleMatches: a.ruleMatches,
    headline: a.headline,
    inputs: {
      runId: run?.runId,
      combined: combined?.kind === 'found' ? { detected: combined.obs.detected, referencePositives: combined.obs.referencePositives } : null,
      trainingDataset: rel.candidate.trainingDataset,
      artifactId: rel.candidate.artifactId,
    },
  };
}

// ------------------------------------------------------------------ panel view model

export interface FindingView extends Finding {
  ownerLabel: string;
  sourceLinks: { label: string; issueKey?: string }[];
}

export interface PanelView {
  mode: 'setup' | 'release' | 'decision' | 'card';
  projectKey?: string;
  setupDone: boolean;
  sampleLinks?: { key: string; label: string; issueKey: string }[];
  canAdminister?: boolean;
  release?: {
    key: string;
    label: string;
    description: string;
    outcome: Assessment['outcome'];
    outcomeLabel: string;
    headline: string;
    detail: string[];
    nextAction?: { text: string; ownerLabel: string };
    findings: FindingView[];
    stale: boolean;
    staleBecause: string[];
    savedAt?: string;
    showingLive: boolean;
    combined: { present: boolean; detected?: number; referencePositives?: number };
    attachedRunFrom?: string; // release key whose run is attached, if not its own
    trainingDataset?: string;
    otherReleases: { key: string; label: string }[];
    decisionIssueKey?: string;
    followup?: { issueKey: string };
  };
  decision?: RuleEditorView;
}

export interface RuleEditorView {
  issueKey?: string;
  rule?: DecisionRule;
  history: DecisionRule[];
  preview?: string;
  canActivate: boolean;
}

function sourceLinks(f: Finding, releases: ReleaseState[], register: { rules: DecisionRule[] }, config: ProjectConfig) {
  return f.sources.map((s) => {
    const [kind, ref] = s.split(/:(.*)/s);
    if (kind === 'decision') return { label: `Decision ${ref}`, issueKey: ref };
    if (kind === 'card') return { label: `Model card ${ref}`, issueKey: ref };
    if (kind === 'run') {
      const owner = releases.find((r) => r.run.runId === ref);
      return { label: `Run ${ref}`, issueKey: owner?.issue.key };
    }
    if (kind === 'lineage') return { label: `Lineage ${ref}` };
    if (kind === 'plan') return { label: `Change plan ${ref.replace('@', ' r')}` };
    void register;
    void config;
    return { label: s };
  });
}

function headlineText(a: Assessment, rel: ReleaseState, input: AssessmentInput): { headline: string; detail: string[] } {
  const o = a.headline.overall;
  const b = a.headline.baselineOverall;
  const pctOf = (x?: { detected: number; referencePositives: number }) =>
    x && x.referencePositives ? `${Math.round((x.detected * 1000) / x.referencePositives) / 10}%` : 'n/a';
  const detail: string[] = [];
  const headline = o ? `Overall recall ${pctOf(o)} (${o.detected}/${o.referencePositives})${b ? `, baseline ${pctOf(b)}` : ''}.` : 'No overall result yet.';
  const p = primaryFinding(a);
  if (p?.checkId === 'G5' && p.subId) {
    const rule = input.rules.find((r) => r.ruleId === p.subId);
    if (p.status === 'fail' && rule) {
      const baseObs = findObservation(input.baselineRun, rule.requires.metric, rule.requires.slice);
      const baseText = baseObs.kind === 'found' ? ` from ${pctOf(baseObs.obs)}` : '';
      detail.push(`On ${describeSlice(rule.requires.slice)} slides, recall fell${baseText} to ${p.observed}.`);
      detail.push(`Decision ${rule.decisionIssueKey ?? rule.decisionRef} requires at least ${bpLabel(rule.requires.minimumBasisPoints)} on that group. The matching condition is still present.`);
    } else {
      detail.push(p.observed);
    }
  } else if (p) {
    detail.push(`${p.checkId} · ${p.title}: ${p.observed}`);
  } else {
    detail.push('Every required check passes against the current evidence. A qualified reviewer makes the release decision.');
  }
  void rel;
  return { headline, detail };
}

export async function getPanel(ctx: Ctx): Promise<PanelView> {
  const config = await store.getConfig(ctx.projectId);
  const idx = ctx.issueId ? await store.getIssueIndex(ctx.issueId) : undefined;
  const sampleLinks = config?.sample
    ? Object.entries(config.sample.issues).map(([key, ref]) => ({ key, label: sampleLabel(key), issueKey: ref.key }))
    : undefined;
  const view: PanelView = { mode: 'setup', projectKey: ctx.projectKey, setupDone: Boolean(config?.sample), sampleLinks };

  if (idx && idx.projectId === ctx.projectId && idx.kind === 'release') {
    view.mode = 'release';
    view.release = await releaseView(ctx, idx.ref);
    return view;
  }
  if (idx && idx.projectId === ctx.projectId && idx.kind === 'card') {
    view.mode = 'card';
    return view;
  }
  // Any other issue can hold a decision rule ("Use as a future check").
  const register = await store.getRules(ctx.projectId);
  const rule = register.rules.find((r) => r.decisionIssueKey === ctx.issueKey);
  if (rule || (idx && idx.kind === 'decision')) {
    view.mode = 'decision';
  }
  view.decision = await ruleEditorView(ctx, rule);
  view.canAdminister = view.decision.canActivate;
  return view;
}

function sampleLabel(key: string): string {
  return (
    {
      BASE: 'BASE · v2.9 baseline',
      A: 'A · v3.0 new training data',
      B: 'B · v3.1 corrected mix',
      C: 'C · v4.0 new architecture',
      'DEC-4': 'DEC-4 · October rejection',
      'MC-30': 'Model card v3.0',
      'MC-31': 'Model card v3.1',
      'MC-40': 'Model card v4.0',
    } as Record<string, string>
  )[key] ?? key;
}

async function releaseView(ctx: Ctx, key: string): Promise<NonNullable<PanelView['release']>> {
  const pid = ctx.projectId;
  const rel = await store.getRelease(pid, key);
  if (!rel) throw new UserError('This release has no eezo record. Reload the sample project.');
  const { input, config, register, releases } = await buildInput(pid, rel);
  const live = evaluate(input);
  const history = await store.getAssessments(pid, key);
  const restricted = Object.values(input.sourceAccess ?? {}).some((v) => v === false);
  let saved: SavedAssessment | undefined = history[history.length - 1];
  if (!saved && !restricted) {
    // First view: record an initial assessment so later changes have something to be compared with.
    saved = toSaved(rel, live, ctx.accountId, input.run);
    await store.addAssessment(pid, key, saved);
  }
  const stale = Boolean(saved) && saved!.fingerprint !== live.fingerprint;
  // Show the saved record unless the viewer lacks access to a source (then show their own filtered live view).
  const shown: Assessment = restricted || !saved ? live : { ...live, outcome: saved.outcome, findings: saved.findings, headline: saved.headline, ruleMatches: saved.ruleMatches };
  const { headline, detail } = headlineText(shown, rel, input);
  const p = primaryFinding(shown);
  const combined = findObservation(input.run, config.policy.metric, { scanner: 'B', stain: 'weak' });
  const attachedFrom = releases.find((r) => r.run.runId === rel.candidate.runId && r.key !== rel.key)?.key;
  const dec = register.rules.find((r) => r.state === 'active')?.decisionIssueKey;
  const p5 = shown.findings.find((f) => f.checkId === 'G5' && f.subId && f.status !== 'pass');
  const fu = p5 ? await store.getFollowup(pid, key, p5.subId!, register.rules.find((r) => r.ruleId === p5.subId)?.revision ?? 0) : undefined;
  return {
    key,
    label: rel.candidate.label,
    description: rel.description,
    outcome: shown.outcome,
    outcomeLabel: OUTCOME_LABEL[shown.outcome],
    headline,
    detail,
    nextAction: p?.nextAction ? { text: p.nextAction, ownerLabel: ROLE_LABEL[p.ownerRole] ?? p.ownerRole } : undefined,
    findings: shown.findings.map((f) => ({ ...f, ownerLabel: ROLE_LABEL[f.ownerRole] ?? f.ownerRole, sourceLinks: sourceLinks(f, releases, register, config) })),
    stale: stale && !restricted,
    staleBecause: stale && saved ? changedDependencies(saved.dependencies, live.dependencies) : [],
    savedAt: restricted ? undefined : saved?.at,
    showingLive: restricted,
    combined: combined.kind === 'found' ? { present: true, detected: combined.obs.detected, referencePositives: combined.obs.referencePositives } : { present: false },
    attachedRunFrom: attachedFrom,
    trainingDataset: rel.candidate.trainingDataset,
    otherReleases: releases.filter((r) => r.key !== key && r.key !== 'BASE').map((r) => ({ key: r.key, label: r.candidate.label })),
    decisionIssueKey: restricted ? undefined : dec,
    followup: fu ? { issueKey: fu.key } : undefined,
  };
}

// ------------------------------------------------------------------ release actions

async function requireRelease(ctx: Ctx) {
  const idx = ctx.issueId ? await store.getIssueIndex(ctx.issueId) : undefined;
  if (!idx || idx.kind !== 'release' || idx.projectId !== ctx.projectId) throw new UserError('This work item is not an eezo release.');
  const rel = await store.getRelease(ctx.projectId, idx.ref);
  if (!rel) throw new UserError('Release record not found.');
  return rel;
}

export async function recheck(ctx: Ctx) {
  const rel = await requireRelease(ctx);
  const { input } = await buildInput(ctx.projectId, rel);
  const a = evaluate(input);
  const restricted = Object.values(input.sourceAccess ?? {}).some((v) => v === false);
  if (!restricted) await store.addAssessment(ctx.projectId, rel.key, toSaved(rel, a, ctx.accountId, input.run));
  return getPanel(ctx);
}

export async function editCombined(ctx: Ctx, value: { detected: number; referencePositives: number } | null) {
  const rel = await requireRelease(ctx);
  if (value) {
    const { detected, referencePositives } = value;
    if (!Number.isSafeInteger(detected) || !Number.isSafeInteger(referencePositives) || detected < 0 || referencePositives < 0) {
      throw new UserError('Enter whole, non-negative numbers.');
    }
    if (detected > referencePositives) throw new UserError('Detected nuclei cannot exceed reference positives.');
  }
  rel.spec = editCombinedSlice(rel.spec, value);
  rel.run = { ...rel.run, observations: deriveObservations(rel.spec), version: rel.run.version + 1 };
  await store.setRelease(ctx.projectId, rel);
  return getPanel(ctx);
}

export async function attachRun(ctx: Ctx, fromKey: string | null) {
  const rel = await requireRelease(ctx);
  if (fromKey === null || fromKey === rel.key) {
    rel.candidate = { ...rel.candidate, runId: rel.run.runId };
  } else {
    const other = await store.getRelease(ctx.projectId, fromKey);
    if (!other) throw new UserError('Unknown release.');
    rel.candidate = { ...rel.candidate, runId: other.run.runId };
  }
  await store.setRelease(ctx.projectId, rel);
  return getPanel(ctx);
}

export async function changeTrainingData(ctx: Ctx, dataset: string) {
  const rel = await requireRelease(ctx);
  const clean = dataset.trim().slice(0, 80);
  if (!/^[A-Za-z0-9._-]+$/.test(clean)) throw new UserError('Use letters, numbers, dots, dashes or underscores.');
  // Retraining on new data changes the candidate and its lineage together; preprocessing is untouched.
  rel.candidate = { ...rel.candidate, trainingDataset: clean };
  rel.lineage = { ...rel.lineage, trainingDataset: clean, version: rel.lineage.version + 1 };
  await store.setRelease(ctx.projectId, rel);
  return getPanel(ctx);
}

// ------------------------------------------------------------------ comparison (Screen C)

export interface CompareRow {
  field: string;
  baseline: string;
  current: string;
  other: string;
  previous: string;
  changedVsPrevious: boolean;
  differsFromOther: boolean;
}

export async function compare(ctx: Ctx, otherKey?: string) {
  const rel = await requireRelease(ctx);
  const pid = ctx.projectId;
  const { input, releases, config } = await buildInput(pid, rel);
  const current = evaluate(input);
  const base = releases.find((r) => r.key === 'BASE');
  const defaultOther = rel.key === 'A' ? 'B' : rel.key === 'B' ? 'A' : 'B';
  const other = releases.find((r) => r.key === (otherKey ?? defaultOther));
  const otherAssessment = other ? evaluate((await buildInput(pid, other)).input) : undefined;
  const history = await store.getAssessments(pid, rel.key);
  const latest = history[history.length - 1];
  const previous = history.length >= 2 ? history[history.length - 2] : undefined;
  const otherRun = other ? resolveRun(other, releases) : undefined;
  const metric = config.policy.metric;

  const cell = (run: ValidationRun | undefined, slice: Record<string, string>) => {
    const o = findObservation(run, metric, slice);
    if (o.kind === 'conflict') return 'conflicting';
    if (o.kind === 'absent') return '—';
    return `${o.obs.detected}/${o.obs.referencePositives}`;
  };
  const prevCell = (s?: SavedAssessment, field?: string) => {
    if (!s) return '—';
    if (field === 'combined') return s.inputs.combined ? `${s.inputs.combined.detected}/${s.inputs.combined.referencePositives}` : '—';
    if (field === 'overall') return s.headline.overall ? `${s.headline.overall.detected}/${s.headline.overall.referencePositives}` : '—';
    if (field === 'outcome') return OUTCOME_LABEL[s.outcome];
    if (field === 'run') return s.inputs.runId ?? '—';
    if (field === 'data') return s.inputs.trainingDataset ?? '—';
    return '—';
  };
  // "Previous" = the most recent saved assessment for this release (what the team last recorded).
  const rows: CompareRow[] = [];
  const push = (field: string, b: string, c: string, o: string, p: string) =>
    rows.push({ field, baseline: b, current: c, other: o, previous: p, changedVsPrevious: p !== '—' && p !== c, differsFromOther: o !== c });
  const curRun = input.run;
  push('Outcome', 'Reference', OUTCOME_LABEL[current.outcome], otherAssessment ? OUTCOME_LABEL[otherAssessment.outcome] : '—', prevCell(latest, 'outcome'));
  push('Overall recall', cell(base?.run, {}), cell(curRun, {}), cell(otherRun, {}), prevCell(latest, 'overall'));
  push('Scanner A', cell(base?.run, { scanner: 'A' }), cell(curRun, { scanner: 'A' }), cell(otherRun, { scanner: 'A' }), '—');
  push('Scanner B', cell(base?.run, { scanner: 'B' }), cell(curRun, { scanner: 'B' }), cell(otherRun, { scanner: 'B' }), '—');
  push('Weak stain (all scanners)', cell(base?.run, { stain: 'weak' }), cell(curRun, { stain: 'weak' }), cell(otherRun, { stain: 'weak' }), '—');
  push('Scanner B × weak stain', cell(base?.run, { scanner: 'B', stain: 'weak' }), cell(curRun, { scanner: 'B', stain: 'weak' }), cell(otherRun, { scanner: 'B', stain: 'weak' }), prevCell(latest, 'combined'));
  push('Validation run', base?.run.runId ?? '—', curRun?.runId ?? '—', otherRun?.runId ?? '—', prevCell(latest, 'run'));
  push('Training data', base?.candidate.trainingDataset ?? '—', rel.candidate.trainingDataset ?? '—', other?.candidate.trainingDataset ?? '—', prevCell(latest, 'data'));
  push('Preprocessing', base?.candidate.preprocessing?.join(', ') ?? '—', rel.candidate.preprocessing?.join(', ') ?? '—', other?.candidate.preprocessing?.join(', ') ?? '—', '—');
  push('Change type', base?.candidate.changeType ?? '—', rel.candidate.changeType ?? '—', other?.candidate.changeType ?? '—', '—');

  return {
    releaseLabel: rel.candidate.label,
    otherKey: other?.key,
    otherLabel: other?.candidate.label ?? '—',
    rows,
    whatChanged: explainChange(previous, latest),
    history: history.slice(-6).reverse().map((h) => ({ at: h.at, outcome: OUTCOME_LABEL[h.outcome], fingerprint: h.fingerprint.slice(0, 8) })),
  };
}

/** Explain how the last two saved assessments differ, distinguishing new evidence from a measured change. */
export function explainChange(prev?: SavedAssessment, next?: SavedAssessment): string[] {
  if (!prev || !next) return ['Only one assessment has been saved. Recheck after a change to compare.'];
  const out: string[] = [];
  if (prev.outcome !== next.outcome) out.push(`Outcome changed from ${OUTCOME_LABEL[prev.outcome]} to ${OUTCOME_LABEL[next.outcome]}.`);
  const key = (f: Finding) => `${f.checkId}${f.subId ? ':' + f.subId : ''}`;
  const before = new Map(prev.findings.map((f) => [key(f), f]));
  for (const f of next.findings) {
    const b = before.get(key(f));
    if (!b) {
      out.push(`${key(f)} is new: ${f.status}.`);
      continue;
    }
    if (b.status === f.status && b.observed === f.observed) continue;
    let kind = 'Changed';
    if (b.status === 'missing' && (f.status === 'pass' || f.status === 'fail')) kind = 'Newly supplied evidence';
    else if (b.status === 'fail' && f.status === 'pass') kind = 'Measured improvement';
    else if (b.status === 'pass' && f.status === 'fail') kind = 'Measured regression';
    else if (f.status === 'missing') kind = 'Evidence withdrawn or invalid';
    out.push(`${kind} · ${f.title}: ${b.observed} → ${f.observed}`);
  }
  const deps = changedDependencies(prev.dependencies, next.dependencies);
  if (deps.length) out.push(`Inputs that changed: ${deps.join(', ')}.`);
  if (!out.length) out.push('No change between the last two saved assessments.');
  return out;
}

/** Read-only simulation: exclude a rule and show what the general policy alone would conclude. Never saved. */
export async function simulateWithout(ctx: Ctx, ruleId: string) {
  const rel = await requireRelease(ctx);
  const { input } = await buildInput(ctx.projectId, rel);
  const real = evaluate(input);
  const sim = evaluate({ ...input, simulateExcludeRules: [ruleId] });
  const missed = real.findings.filter((f) => f.checkId === 'G5' && f.subId === ruleId && f.status !== 'pass');
  return {
    realOutcome: OUTCOME_LABEL[real.outcome],
    simulatedOutcome: OUTCOME_LABEL[sim.outcome],
    missed: missed.map((f) => `${f.title}: ${f.observed}`),
    note: 'Simulation only. The real assessment is unchanged and this view can never approve a release.',
  };
}

// ------------------------------------------------------------------ follow-up (one write action)

function followupDraft(rel: ReleaseState, f: Finding, rule: DecisionRule | undefined, ownerLabel: string) {
  const summary = `[eezo] ${rel.candidate.label}: ${f.status === 'fail' ? 'regression' : 'missing evidence'} for ${rule?.ruleId ?? f.checkId}`;
  const paragraphs = [
    `Release: ${rel.candidate.label} (${rel.issue.key}), artifact ${rel.candidate.artifactId ?? 'not declared'}.`,
    `Check: ${f.title} — ${f.status === 'fail' ? 'measured failure' : 'evidence missing'}.`,
    `Observed: ${f.observed}`,
    `Required: ${f.expected}`,
    `Next action: ${f.nextAction ?? 'Investigate.'}`,
    `Suggested owner: ${ownerLabel}.`,
    rule ? `Decision source: ${rule.decisionIssueKey ?? rule.decisionRef} (rule revision ${rule.revision}).` : '',
    'Created by eezo after confirmation. eezo does not authorize release; a qualified reviewer decides.',
  ].filter(Boolean);
  return { summary, paragraphs };
}

export async function followupPreview(ctx: Ctx) {
  const rel = await requireRelease(ctx);
  const { input, register, config } = await buildInput(ctx.projectId, rel);
  const a = evaluate(input);
  const f = primaryFinding(a);
  if (!f) return { available: false as const, reason: 'Every check passes. No follow-up is needed.' };
  if (f.reasonCodes.includes('SOURCE_INACCESSIBLE')) return { available: false as const, reason: 'A required source is not available to you, so eezo will not draft a follow-up from it.' };
  const rule = f.subId ? register.rules.find((r) => r.ruleId === f.subId) : undefined;
  const existing = rule ? await store.getFollowup(ctx.projectId, rel.key, rule.ruleId, rule.revision) : undefined;
  const ownerLabel = ROLE_LABEL[f.ownerRole] ?? f.ownerRole;
  const draft = followupDraft(rel, f, rule, ownerLabel);
  return {
    available: true as const,
    existing: existing ? existing.key : undefined,
    summary: draft.summary,
    paragraphs: draft.paragraphs,
    ownerLabel,
    assigneeConfigured: Boolean(config.roles[f.ownerRole]),
  };
}

export async function followupCreate(ctx: Ctx) {
  const rel = await requireRelease(ctx);
  const { input, register, config } = await buildInput(ctx.projectId, rel);
  const a = evaluate(input);
  const f = primaryFinding(a);
  if (!f) throw new UserError('Every check passes. No follow-up is needed.');
  if (f.reasonCodes.includes('SOURCE_INACCESSIBLE')) throw new UserError('A required source is not available to you.');
  const rule = f.subId ? register.rules.find((r) => r.ruleId === f.subId) : undefined;
  const dedupeRule = rule?.ruleId ?? f.checkId;
  const dedupeRev = rule?.revision ?? 0;
  const existing = await store.getFollowup(ctx.projectId, rel.key, dedupeRule, dedupeRev);
  if (existing && (await canRead(existing.key))) return { issueKey: existing.key, reused: true };
  const draft = followupDraft(rel, f, rule, ROLE_LABEL[f.ownerRole] ?? f.ownerRole);
  const typeId = await pickIssueTypeId(ctx.projectId);
  const created = await createIssue(ctx.projectId, typeId, draft.summary, draft.paragraphs, config.roles[f.ownerRole]);
  await store.setFollowup(ctx.projectId, rel.key, dedupeRule, dedupeRev, { id: created.id, key: created.key });
  await linkIssues(rel.issue.key, created.key).catch(() => undefined);
  if (rule?.decisionIssueKey) await linkIssues(rule.decisionIssueKey, created.key).catch(() => undefined);
  return { issueKey: created.key, reused: false };
}

// ------------------------------------------------------------------ rules (Screen B)


async function ruleEditorView(ctx: Ctx, rule?: DecisionRule): Promise<RuleEditorView> {
  const register = await store.getRules(ctx.projectId);
  const canActivate = await hasProjectPermission(ctx.projectId, 'ADMINISTER_PROJECTS').catch(() => false);
  return {
    issueKey: ctx.issueKey,
    rule,
    history: rule ? register.history.filter((h) => h.ruleId === rule.ruleId).slice(-10).reverse() : [],
    preview: rule ? rulePreview(rule) : undefined,
    canActivate,
  };
}

export interface RuleForm {
  ruleId: string;
  modelFamily: string;
  preprocessing: string;
  scanner: string;
  sliceScanner: string;
  sliceStain: string;
  minimumPercent: string; // e.g. "85" or "85.5"
  minimumReferencePositives: string;
  evaluationSet: string;
  protocol: string;
  ownerRole: string;
  rationale: string;
}

const ID_RE = /^[A-Za-z0-9._-]{1,40}$/;

export function parseRuleForm(form: RuleForm): Omit<DecisionRule, 'revision' | 'state' | 'decisionRef'> {
  const req = (v: string, name: string) => {
    const t = (v ?? '').trim();
    if (!t) throw new UserError(`${name} is required.`);
    if (!ID_RE.test(t)) throw new UserError(`${name} may contain letters, numbers, dots, dashes or underscores.`);
    return t;
  };
  const opt = (v: string, name: string) => ((v ?? '').trim() ? req(v, name) : undefined);
  const pctMatch = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec((form.minimumPercent ?? '').trim());
  if (!pctMatch) throw new UserError('Minimum recall must be a percentage such as 85 or 85.5.');
  const bp = Number(pctMatch[1]) * 100 + Number((pctMatch[2] ?? '').padEnd(2, '0') || 0);
  if (bp <= 0 || bp > 10000) throw new UserError('Minimum recall must be between 0 and 100%.');
  const minRef = Number(form.minimumReferencePositives);
  if (!Number.isSafeInteger(minRef) || minRef < 1) throw new UserError('Minimum reference positives must be a whole number of at least 1.');
  const slice: Record<string, string> = {};
  const ss = opt(form.sliceScanner, 'Subgroup scanner');
  const st = opt(form.sliceStain, 'Subgroup stain');
  if (ss) slice.scanner = ss;
  if (st) slice.stain = st;
  if (!Object.keys(slice).length) throw new UserError('Name the subgroup the concern is about.');
  const owner = (form.ownerRole ?? '').trim();
  if (!ROLE_LABEL[owner]) throw new UserError('Choose an owner role.');
  return {
    ruleId: req(form.ruleId, 'Rule ID'),
    appliesWhen: {
      modelFamily: req(form.modelFamily, 'Model family'),
      preprocessing: opt(form.preprocessing, 'Preprocessing step'),
      supportedScannersContain: opt(form.scanner, 'Scanner'),
    },
    requires: {
      metric: 'tumour_nucleus_recall',
      slice,
      minimumBasisPoints: bp,
      minimumReferencePositives: minRef,
      evaluationSet: req(form.evaluationSet, 'Evaluation set'),
      protocol: req(form.protocol, 'Protocol'),
    },
    ownerRole: owner,
    rationale: (form.rationale ?? '').slice(0, 1000),
  };
}

/** Save a rule revision. Drafts can be saved by anyone who can view the issue; activation needs project admin. */
export async function saveRule(ctx: Ctx, form: RuleForm, state: DecisionRule['state'], rationale: string) {
  if (!ctx.issueKey) throw new UserError('Open the decision work item to edit its rule.');
  if (state !== 'draft') {
    const ok = await hasProjectPermission(ctx.projectId, 'ADMINISTER_PROJECTS').catch(() => false);
    if (!ok) throw new UserError('Only a project administrator can activate, revise or retire an active rule.');
  }
  if (!(rationale ?? '').trim()) throw new UserError('Record why this revision is being made.');
  const parsed = parseRuleForm(form);
  const register = await store.getRules(ctx.projectId);
  const idx = register.rules.findIndex((r) => r.decisionIssueKey === ctx.issueKey || r.ruleId === parsed.ruleId);
  const prev = idx >= 0 ? register.rules[idx] : undefined;
  if (prev && prev.decisionIssueKey && prev.decisionIssueKey !== ctx.issueKey) throw new UserError(`Rule ${parsed.ruleId} belongs to ${prev.decisionIssueKey}.`);
  if (prev && prev.state !== 'draft' && state === 'draft') {
    const ok = await hasProjectPermission(ctx.projectId, 'ADMINISTER_PROJECTS').catch(() => false);
    if (!ok) throw new UserError('Only a project administrator can revise an active or retired rule.');
  }
  const me = await myself().catch(() => ({ displayName: 'Unknown user', accountId: ctx.accountId }));
  const next: DecisionRule = {
    ...parsed,
    revision: (prev?.revision ?? 0) + 1,
    state,
    decisionRef: prev?.decisionRef ?? parsed.ruleId,
    decisionIssueKey: ctx.issueKey,
    rationale: rationale.trim().slice(0, 1000),
    updatedBy: me.displayName,
    updatedAt: new Date().toISOString(),
  };
  if (idx >= 0) register.rules[idx] = next;
  else register.rules.push(next);
  register.history.push(next);
  register.history = register.history.slice(-60);
  await store.setRules(ctx.projectId, register);
  if (ctx.issueId) await store.setIssueIndex(ctx.issueId, { projectId: ctx.projectId, kind: 'decision', ref: next.ruleId });
  return getPanel(ctx);
}

export async function setRuleState(ctx: Ctx, state: DecisionRule['state'], rationale: string) {
  const register = await store.getRules(ctx.projectId);
  const rule = register.rules.find((r) => r.decisionIssueKey === ctx.issueKey);
  if (!rule) throw new UserError('No rule on this work item.');
  const r = rule;
  const form: RuleForm = {
    ruleId: r.ruleId,
    modelFamily: r.appliesWhen.modelFamily ?? '',
    preprocessing: r.appliesWhen.preprocessing ?? '',
    scanner: r.appliesWhen.supportedScannersContain ?? '',
    sliceScanner: r.requires.slice.scanner ?? '',
    sliceStain: r.requires.slice.stain ?? '',
    minimumPercent: (r.requires.minimumBasisPoints / 100).toString(),
    minimumReferencePositives: String(r.requires.minimumReferencePositives),
    evaluationSet: r.requires.evaluationSet,
    protocol: r.requires.protocol,
    ownerRole: r.ownerRole,
    rationale: r.rationale ?? '',
  };
  return saveRule(ctx, form, state, rationale);
}

export async function listRules(projectId: string) {
  const register = await store.getRules(projectId);
  return register.rules.map((r) => ({ ...r, preview: rulePreview(r) }));
}

// ------------------------------------------------------------------ sample project

export async function loadSample(ctx: Ctx) {
  const pid = ctx.projectId;
  const canCreate = await hasProjectPermission(pid, 'CREATE_ISSUES').catch(() => false);
  if (!canCreate) throw new UserError('You need permission to create work items in this project to load the sample.');
  const existing = await store.getConfig(pid);
  const ds = sampleDataset();
  const me = await myself();

  // Reopen an existing sample set: keep every issue that still exists, recreate only what is missing.
  const issues: Record<string, { id: string; key: string }> = {};
  if (existing?.sample) {
    for (const [k, ref] of Object.entries(existing.sample.issues)) if (await canRead(ref.key)) issues[k] = ref;
  }
  const typeId = await pickIssueTypeId(pid);
  const ensure = async (k: string, summary: string, paragraphs: string[]) => {
    if (issues[k]) return issues[k];
    const created = await createIssue(pid, typeId, summary, paragraphs);
    issues[k] = { id: created.id, key: created.key };
    return issues[k];
  };

  const dec = await ensure('DEC-4', '[eezo sample] DEC-4 · Rejected: stain-norm-v2 misses weak-stain Scanner B nuclei', [
    'October review (synthetic). The preprocessing configuration stain-norm-v2 was rejected because it missed tumour nuclei on weakly stained Scanner B slides.',
    'Required for future PathScore releases that keep this step: Scanner B × weak stain recall of at least 85% with at least 100 reference positives on LOCK-07 / EVAL-2.',
    'Owner: validation lead. Open the eezo panel on this work item to see the reusable check. All data is fictional.',
  ]);
  for (const r of ds.releases) {
    await ensure(r.key, r.summary, [r.description, 'Open the eezo panel to see the release check. All data is fictional.']);
  }
  for (const r of ds.releases) {
    if (!r.modelCard) continue;
    await ensure(r.modelCard.ref, `[eezo sample] ${r.modelCard.ref} · Model card for ${r.candidate.label}`, [
      `Documentation record (synthetic). Names artifact ${r.modelCard.artifactId} and validation run ${r.modelCard.runId}. Reviewed revision ${r.modelCard.revisedAt.slice(0, 10)}.`,
    ]);
  }

  const created = !existing?.sample;
  const config: ProjectConfig = {
    projectId: pid,
    projectKey: ctx.projectKey ?? existing?.projectKey ?? '',
    policy: existing?.policy ?? ds.policy,
    plan: existing?.plan ?? ds.plan,
    roles: existing?.roles ?? { 'validation-lead': me.accountId, 'ml-lead': me.accountId },
    sample: { issues, createdAt: existing?.sample?.createdAt ?? new Date().toISOString(), createdBy: existing?.sample?.createdBy ?? me.accountId },
  };
  await store.setConfig(config);

  // Release records: create only when absent so a judge's edits are never overwritten here.
  for (const r of ds.releases) {
    const issue = issues[r.key];
    const current = await store.getRelease(pid, r.key);
    if (!current || current.issue.id !== issue.id) {
      await writeRelease(pid, r, issue, issues);
    }
    await store.setIssueIndex(issue.id, { projectId: pid, kind: 'release', ref: r.key });
  }
  for (const r of ds.releases) {
    if (r.modelCard) await store.setIssueIndex(issues[r.modelCard.ref].id, { projectId: pid, kind: 'card', ref: r.modelCard.ref });
  }

  // The DEC-4 rule: seeded as an active rule recorded by a synthetic reviewer, bound to the real issue key.
  const register = await store.getRules(pid);
  if (!register.rules.some((r) => r.ruleId === 'DEC-4')) {
    const rule: DecisionRule = { ...ds.rule, decisionIssueKey: dec.key };
    register.rules.push(rule);
    register.history.push({ ...rule, revision: 1, state: 'draft', updatedAt: '2026-10-12T15:00:00.000Z', rationale: 'Draft from the October rejection.' }, rule);
    await store.setRules(pid, register);
  }
  await store.setIssueIndex(dec.id, { projectId: pid, kind: 'decision', ref: 'DEC-4' });

  if (created || Object.keys(issues).length) {
    // Link the decision to the releases it governs and each card to its release (best effort, idempotent enough for a demo).
    if (created) {
      for (const k of ['A', 'B', 'C']) await linkIssues(issues[k].key, dec.key).catch(() => undefined);
      for (const r of ds.releases) if (r.modelCard) await linkIssues(issues[r.key].key, issues[r.modelCard.ref].key).catch(() => undefined);
    }
  }
  return { created, links: Object.entries(issues).map(([key, ref]) => ({ key, label: sampleLabel(key), issueKey: ref.key })) };
}

async function writeRelease(pid: string, r: SampleRelease, issue: { id: string; key: string }, issues: Record<string, { id: string; key: string }>) {
  const cardRef = r.modelCard ? issues[r.modelCard.ref]?.key : undefined;
  const state: ReleaseState = {
    key: r.key,
    issue,
    candidate: { ...r.candidate, modelCardRef: cardRef },
    spec: r.spec,
    run: r.run,
    lineage: r.lineage,
    modelCard: r.modelCard && cardRef ? { ...r.modelCard, ref: cardRef } : undefined,
    description: r.description,
  };
  await store.setRelease(pid, state);
}

/** Separate, confirmed reset: restores the synthetic evidence and DEC-4 to their starting state. Issues are kept. */
export async function resetSample(ctx: Ctx, confirmation: string) {
  if (confirmation !== 'RESET') throw new UserError('Type RESET to confirm.');
  const pid = ctx.projectId;
  const config = await store.getConfig(pid);
  if (!config?.sample) throw new UserError('No sample project to reset.');
  const canCreate = await hasProjectPermission(pid, 'CREATE_ISSUES').catch(() => false);
  if (!canCreate) throw new UserError('You need permission to create work items in this project.');
  const ds = sampleDataset();
  for (const r of ds.releases) {
    const issue = config.sample.issues[r.key];
    if (!issue) continue;
    await writeRelease(pid, r, issue, config.sample.issues);
    await store.clearAssessments(pid, r.key);
  }
  const register = await store.getRules(pid);
  const dec = config.sample.issues['DEC-4'];
  const rule: DecisionRule = { ...ds.rule, decisionIssueKey: dec?.key };
  register.rules = [...register.rules.filter((r) => r.ruleId !== 'DEC-4'), rule];
  register.history.push(rule);
  await store.setRules(pid, register);
  return getPanel(ctx);
}

export function friendlyError(e: unknown): string {
  if (e instanceof UserError) return e.message;
  if (e instanceof JiraError) {
    if (e.status === 401 || e.status === 403) return 'Jira refused the request with your permissions.';
    if (e.status === 404) return 'A Jira item eezo needs could not be found or is not visible to you.';
    return 'Jira returned an error. Try again.';
  }
  console.error(e);
  return 'Something went wrong. Try again.';
}

export { getIssue };
