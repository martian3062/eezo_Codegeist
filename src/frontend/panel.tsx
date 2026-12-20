import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  ButtonGroup,
  DynamicTable,
  Heading,
  Inline,
  Label,
  Link,
  List,
  ListItem,
  Lozenge,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Select,
  Spinner,
  Stack,
  Strong,
  Text,
  TextArea,
  Textfield,
  Toggle,
  xcss,
} from '@forge/react';
import { invoke, router } from '@forge/bridge';
import { ROLE_LABEL, rulePreview } from '../engine/labels';
import type { DecisionRule, Finding } from '../engine/types';

// ---------------------------------------------------------------- types mirrored from the resolver

interface FindingView extends Finding {
  ownerLabel: string;
  sourceLinks: { label: string; issueKey?: string }[];
}
interface ReleaseView {
  key: string;
  label: string;
  description: string;
  outcome: 'SCOPE_REVIEW' | 'HOLD' | 'EVIDENCE_MISSING' | 'READY_FOR_HUMAN_REVIEW';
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
  attachedRunFrom?: string;
  trainingDataset?: string;
  otherReleases: { key: string; label: string }[];
  decisionIssueKey?: string;
  followup?: { issueKey: string };
}
interface RuleEditorView {
  issueKey?: string;
  rule?: DecisionRule;
  history: DecisionRule[];
  preview?: string;
  canActivate: boolean;
}
interface PanelView {
  mode: 'setup' | 'release' | 'decision' | 'card';
  projectKey?: string;
  setupDone: boolean;
  sampleLinks?: { key: string; label: string; issueKey: string }[];
  canAdminister?: boolean;
  release?: ReleaseView;
  decision?: RuleEditorView;
}
type Result<T> = { ok: true; data: T } | { ok: false; error: string };

async function call<T>(name: string, payload: Record<string, unknown> = {}): Promise<T> {
  const r = (await invoke(name, payload)) as Result<T>;
  if (!r.ok) throw new Error(r.error);
  return r.data;
}

// ---------------------------------------------------------------- presentation helpers

const OUTCOME_APPEARANCE = {
  HOLD: 'error',
  EVIDENCE_MISSING: 'warning',
  SCOPE_REVIEW: 'discovery',
  READY_FOR_HUMAN_REVIEW: 'success',
} as const;

const OUTCOME_ICON = { HOLD: '⛔', EVIDENCE_MISSING: '⚠️', SCOPE_REVIEW: '🧭', READY_FOR_HUMAN_REVIEW: '✅' } as const;

function StatusLozenge({ status }: { status: Finding['status'] }) {
  // Text and icon always accompany colour.
  const map = {
    pass: { a: 'success', t: '✓ Pass' },
    fail: { a: 'removed', t: '✕ Fail' },
    missing: { a: 'moved', t: '? Missing' },
    scope: { a: 'new', t: '↗ Scope review' },
    'not-applicable': { a: 'default', t: '– N/A' },
  } as const;
  const m = map[status];
  return <Lozenge appearance={m.a}>{m.t}</Lozenge>;
}

const IssueLink = ({ k, children }: { k: string; children?: string }) => <Link href={`/browse/${k}`}>{children ?? k}</Link>;

const when = (iso?: string) => (iso ? new Date(iso).toLocaleString() : '—');

const card = xcss({ padding: 'space.150', borderColor: 'color.border', borderStyle: 'solid', borderWidth: 'border.width', borderRadius: 'radius.medium' });

// ---------------------------------------------------------------- app

function App() {
  const [view, setView] = useState<PanelView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async <T,>(name: string, payload?: Record<string, unknown>, apply: (d: T) => void = (d) => setView(d as unknown as PanelView)) => {
    setBusy(true);
    setError(null);
    try {
      apply(await call<T>(name, payload));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    run<PanelView>('getPanel');
  }, []);

  if (!view) {
    return error ? <SectionMessage appearance="error" title="eezo could not load">{<Text>{error}</Text>}</SectionMessage> : <Spinner label="Loading eezo" />;
  }

  return (
    <Stack space="space.200">
      {error && (
        <SectionMessage appearance="error" title="That did not work">
          <Text>{error}</Text>
        </SectionMessage>
      )}
      {view.mode === 'release' && view.release && <Release view={view} rel={view.release} busy={busy} run={run} setError={setError} />}
      {view.mode === 'card' && (
        <SectionMessage appearance="information" title="Release documentation record">
          <Text>eezo checks that this model card names the current artifact and validation run and has a reviewed revision after the run (check G6).</Text>
        </SectionMessage>
      )}
      {(view.mode === 'decision' || view.mode === 'setup') && view.decision && <DecisionEditor ed={view.decision} busy={busy} run={run} />}
      {view.mode !== 'release' && <Setup view={view} busy={busy} run={run} />}
      <Text size="small" color="color.text.subtlest">
        eezo organizes release evidence and checks team policies. It does not diagnose patients, validate a medical device, determine regulatory obligations or authorize release. Sample data is synthetic.
      </Text>
    </Stack>
  );
}

type RunFn = <T>(name: string, payload?: Record<string, unknown>, apply?: (d: T) => void) => Promise<void>;

// ---------------------------------------------------------------- Screen A: release panel

function Release({ view, rel, busy, run, setError }: { view: PanelView; rel: ReleaseView; busy: boolean; run: RunFn; setError: (e: string | null) => void }) {
  const [showCompare, setShowCompare] = useState(false);
  const [showEditor, setShowEditor] = useState(false);
  const [graph, setGraph] = useState<LinkedContextView | null>(null);
  const [sim, setSim] = useState<SimView | null>(null);
  const [followup, setFollowup] = useState<FollowupPreview | null>(null);
  const [created, setCreated] = useState<{ issueKey: string; reused: boolean } | null>(null);

  const p = rel.findings.find((f) => f.status !== 'pass' && f.checkId === 'G5') ?? rel.findings.find((f) => f.status !== 'pass');

  return (
    <Stack space="space.200">
      <SectionMessage appearance={OUTCOME_APPEARANCE[rel.outcome]} title={`${OUTCOME_ICON[rel.outcome]} ${rel.outcomeLabel.toUpperCase()} · ${rel.label}`}>
        <Stack space="space.100">
          <Text>
            <Strong>{rel.headline}</Strong>
          </Text>
          {rel.detail.map((d, i) => (
            <Text key={i}>{d}</Text>
          ))}
          {rel.nextAction && (
            <Text>
              <Strong>Next action</Strong> — {rel.nextAction.ownerLabel}: {rel.nextAction.text}
            </Text>
          )}
          {rel.outcome === 'READY_FOR_HUMAN_REVIEW' && <Text>Ready means every configured check passes. It does not authorize deployment.</Text>}
          {rel.outcome === 'SCOPE_REVIEW' && (
            <Text>The declared change is outside the team’s Predetermined Change Control Plan (PCCP). A qualified reviewer assesses what action is required, whatever the score.</Text>
          )}
        </Stack>
      </SectionMessage>

      {rel.stale && (
        <SectionMessage appearance="warning" title="Stale assessment">
          <Text>Inputs changed since this assessment was saved ({rel.staleBecause.join(', ')}). Recheck to record a new assessment.</Text>
        </SectionMessage>
      )}
      {rel.showingLive && (
        <SectionMessage appearance="information" title="Showing your view">
          <Text>Some evidence is not available to you, so eezo shows a live assessment filtered for your access. It is not saved.</Text>
        </SectionMessage>
      )}

      <ButtonGroup>
        {rel.decisionIssueKey && <Button onClick={() => router.open(`/browse/${rel.decisionIssueKey}`)}>View decision</Button>}
        <Button appearance="primary" isDisabled={busy} onClick={() => run('recheck')}>Recheck</Button>
        <Button isDisabled={busy} onClick={() => setShowCompare(!showCompare)}>{showCompare ? 'Hide comparison' : 'Compare versions'}</Button>
        <Button isDisabled={busy} onClick={() => setShowEditor(!showEditor)}>{showEditor ? 'Close evidence editor' : 'Edit evidence'}</Button>
        {p && (
          <Button
            isDisabled={busy}
            onClick={async () => {
              setError(null);
              try {
                setFollowup(await call<FollowupPreview>('followupPreview'));
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            Draft follow-up
          </Button>
        )}
      </ButtonGroup>
      <Inline space="space.150" alignBlock="center">
        {rel.decisionIssueKey && (
          <Text>
            Decision: <IssueLink k={rel.decisionIssueKey} />
          </Text>
        )}
        {rel.followup && (
          <Text>
            Open follow-up: <IssueLink k={rel.followup.issueKey} />
          </Text>
        )}
        {created && (
          <Text>
            {created.reused ? 'Reused follow-up' : 'Created follow-up'}: <IssueLink k={created.issueKey} />
          </Text>
        )}
        <Text size="small">Last saved: {when(rel.savedAt)}</Text>
      </Inline>

      <Checks rel={rel} />

      {showEditor && <EvidenceEditor rel={rel} busy={busy} run={run} />}
      {showCompare && <Compare otherReleases={rel.otherReleases} />}

      <Box xcss={card}>
        <Stack space="space.100">
          <Heading size="xsmall">Linked context</Heading>
          {!graph ? (
            <Button
              isDisabled={busy}
              onClick={async () => {
                try {
                  setGraph(await call<LinkedContextView>('linkedContext'));
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
            >
              Show linked decisions and evidence
            </Button>
          ) : (
            <LinkedContext ctx={graph} />
          )}
        </Stack>
      </Box>

      {rel.decisionIssueKey && (rel.outcome === 'HOLD' || rel.outcome === 'EVIDENCE_MISSING') && (
        <Box xcss={card}>
          <Stack space="space.100">
            <Heading size="xsmall">Optional comparison (read-only)</Heading>
            <Text>Simulate the general policy without the recorded decision to see what it would have missed. The real assessment stays unchanged.</Text>
            {!sim ? (
              <Button isDisabled={busy} onClick={async () => setSim(await call<SimView>('simulate', { ruleId: 'DEC-4' }).catch((e) => (setError(e.message), null)))}>
                Simulate without DEC-4
              </Button>
            ) : (
              <Stack space="space.050">
                <Text>
                  Real outcome: <Strong>{sim.realOutcome}</Strong> · Without the rule: <Strong>{sim.simulatedOutcome}</Strong>
                </Text>
                {sim.missed.map((m, i) => (
                  <Text key={i}>Would have missed — {m}</Text>
                ))}
                <Text size="small">{sim.note}</Text>
              </Stack>
            )}
          </Stack>
        </Box>
      )}

      <ModalTransition>
        {followup && (
          <Modal onClose={() => setFollowup(null)}>
            <ModalHeader>
              <ModalTitle>Create a Jira follow-up?</ModalTitle>
            </ModalHeader>
            <ModalBody>
              {!followup.available ? (
                <Text>{followup.reason}</Text>
              ) : (
                <Stack space="space.100">
                  {followup.existing && (
                    <SectionMessage appearance="information">
                      <Text>
                        An open follow-up already exists for this release and rule revision: <IssueLink k={followup.existing} />. Confirming will reuse it.
                      </Text>
                    </SectionMessage>
                  )}
                  <Text>
                    <Strong>{followup.summary}</Strong>
                  </Text>
                  {followup.paragraphs.map((t, i) => (
                    <Text key={i}>{t}</Text>
                  ))}
                  <Text size="small">
                    Suggested owner: {followup.ownerLabel}
                    {followup.assigneeConfigured ? ' (assigned automatically)' : ' (not assigned — no person configured for this role)'}. The follow-up is created in this project, so it is no more widely visible than the release.
                  </Text>
                </Stack>
              )}
            </ModalBody>
            <ModalFooter>
              <Button appearance="subtle" onClick={() => setFollowup(null)}>
                Cancel
              </Button>
              {followup.available && (
                <Button
                  appearance="primary"
                  isDisabled={busy}
                  onClick={async () => {
                    try {
                      setCreated(await call<{ issueKey: string; reused: boolean }>('followupCreate'));
                      setFollowup(null);
                    } catch (e) {
                      setError((e as Error).message);
                      setFollowup(null);
                    }
                  }}
                >
                  {followup.existing ? 'Reuse follow-up' : 'Create follow-up'}
                </Button>
              )}
            </ModalFooter>
          </Modal>
        )}
      </ModalTransition>
      <Text size="small">Project {view.projectKey} · release {rel.key}</Text>
    </Stack>
  );
}

function Checks({ rel }: { rel: ReleaseView }) {
  return (
    <DynamicTable
      caption="Release checks"
      head={{
        cells: [
          { key: 'check', content: 'Check' },
          { key: 'status', content: 'Status' },
          { key: 'observed', content: 'Observed' },
          { key: 'expected', content: 'Expected' },
          { key: 'source', content: 'Source' },
          { key: 'owner', content: 'Owner' },
        ],
      }}
      rows={rel.findings.map((f, i) => ({
        key: `${f.checkId}-${f.subId ?? ''}-${i}`,
        cells: [
          { key: 'check', content: <Text><Strong>{f.checkId}</Strong> · {f.title}</Text> },
          { key: 'status', content: <StatusLozenge status={f.status} /> },
          { key: 'observed', content: <Text>{f.observed}</Text> },
          { key: 'expected', content: <Text size="small">{f.expected}</Text> },
          {
            key: 'source',
            content: (
              <Stack space="space.025">
                {f.sourceLinks.length === 0 ? <Text>—</Text> : f.sourceLinks.map((s, j) => (s.issueKey ? <IssueLink key={j} k={s.issueKey}>{s.label}</IssueLink> : <Text key={j}>{s.label}</Text>))}
              </Stack>
            ),
          },
          { key: 'owner', content: <Text>{f.ownerLabel}</Text> },
        ],
      }))}
    />
  );
}

// ---------------------------------------------------------------- synthetic evidence editor

function EvidenceEditor({ rel, busy, run }: { rel: ReleaseView; busy: boolean; run: RunFn }) {
  const [det, setDet] = useState(String(rel.combined.detected ?? (rel.key === 'A' ? 76 : 90)));
  const [ref, setRef] = useState(String(rel.combined.referencePositives ?? 100));
  const [dataset, setDataset] = useState(rel.trainingDataset ?? '');
  const runOptions = [{ label: `Its own run (${rel.label})`, value: '' }, ...rel.otherReleases.map((r) => ({ label: `Run from ${r.label}`, value: r.key }))];
  const selected = runOptions.find((o) => o.value === (rel.attachedRunFrom ?? '')) ?? runOptions[0];
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="xsmall">Synthetic evidence editor</Heading>
        <Text>Edits change the evidence, not the saved assessment. Press Recheck to record a new assessment.</Text>
        <Text>
          <Strong>Scanner B × weak stain result</Strong>: {rel.combined.present ? `${rel.combined.detected}/${rel.combined.referencePositives} reported` : 'not reported — only separate scanner and stain results exist'}
        </Text>
        <Inline space="space.100" alignBlock="end">
          <Stack>
            <Label labelFor="det">Detected nuclei</Label>
            <Textfield id="det" value={det} onChange={(e) => setDet(e.target.value)} width={90} />
          </Stack>
          <Stack>
            <Label labelFor="ref">Reference positives</Label>
            <Textfield id="ref" value={ref} onChange={(e) => setRef(e.target.value)} width={90} />
          </Stack>
          <Button isDisabled={busy} appearance="primary" onClick={() => run('editCombined', { detected: det, referencePositives: ref })}>
            {rel.combined.present ? 'Update result' : 'Supply combined result'}
          </Button>
          {rel.combined.present && (
            <Button isDisabled={busy} onClick={() => run('editCombined', { remove: true })}>
              Withdraw combined result
            </Button>
          )}
        </Inline>
        <Text size="small">Scanner A and the other Scanner B nuclei stay fixed, so scanner and overall totals reconcile automatically.</Text>
        <Stack>
          <Label labelFor="run">Attached validation report</Label>
          <Select
            inputId="run"
            options={runOptions}
            value={selected}
            onChange={(o: { value: string }) => run('attachRun', { fromKey: o.value || null })}
          />
        </Stack>
        <Inline space="space.100" alignBlock="end">
          <Stack>
            <Label labelFor="ds">Training dataset (retrain)</Label>
            <Textfield id="ds" value={dataset} onChange={(e) => setDataset(e.target.value)} />
          </Stack>
          <Button isDisabled={busy} onClick={() => run('changeTrainingData', { dataset })}>
            Change dataset
          </Button>
        </Inline>
        <Text size="small">Retraining changes the dataset and lineage; the preprocessing step stays, so earlier decisions keyed on it still apply.</Text>
      </Stack>
    </Box>
  );
}

// ---------------------------------------------------------------- Screen C: comparison

interface CompareView {
  releaseLabel: string;
  otherKey?: string;
  otherLabel: string;
  rows: { field: string; baseline: string; current: string; other: string; previous: string; changedVsPrevious: boolean; differsFromOther: boolean }[];
  whatChanged: string[];
  history: { at: string; outcome: string; fingerprint: string }[];
}

function Compare({ otherReleases }: { otherReleases: { key: string; label: string }[] }) {
  const [data, setData] = useState<CompareView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = (otherKey?: string) =>
    call<CompareView>('compare', otherKey ? { otherKey } : {})
      .then(setData)
      .catch((e) => setErr(e.message));
  useEffect(() => {
    load();
  }, []);
  if (err) return <Text>{err}</Text>;
  if (!data) return <Spinner label="Comparing" />;
  const options = otherReleases.map((r) => ({ label: r.label, value: r.key }));
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Heading size="xsmall">Evidence comparison</Heading>
        <Stack>
          <Label labelFor="other">Compare with</Label>
          <Select inputId="other" options={options} value={options.find((o) => o.value === data.otherKey)} onChange={(o: { value: string }) => load(o.value)} />
        </Stack>
        <DynamicTable
          head={{
            cells: [
              { key: 'f', content: 'Field' },
              { key: 'b', content: 'Baseline v2.9' },
              { key: 'c', content: data.releaseLabel },
              { key: 'o', content: data.otherLabel },
              { key: 'p', content: 'Last saved' },
            ],
          }}
          rows={data.rows.map((r) => ({
            key: r.field,
            cells: [
              { key: 'f', content: <Text>{r.field}</Text> },
              { key: 'b', content: <Text>{r.baseline}</Text> },
              {
                key: 'c',
                content: (
                  <Inline space="space.050">
                    <Text>{r.differsFromOther ? <Strong>{r.current}</Strong> : r.current}</Text>
                    {r.differsFromOther && <Lozenge appearance="inprogress">differs</Lozenge>}
                  </Inline>
                ),
              },
              { key: 'o', content: <Text>{r.differsFromOther ? <Strong>{r.other}</Strong> : r.other}</Text> },
              {
                key: 'p',
                content: (
                  <Inline space="space.050">
                    <Text>{r.previous}</Text>
                    {r.changedVsPrevious && <Lozenge appearance="moved">changed since</Lozenge>}
                  </Inline>
                ),
              },
            ],
          }))}
        />
        <Heading size="xxsmall">What changed between the last two saved assessments</Heading>
        <List type="unordered">
          {data.whatChanged.map((w, i) => (
            <ListItem key={i}>
              <Text>{w}</Text>
            </ListItem>
          ))}
        </List>
        <Text size="small">
          History: {data.history.map((h) => `${when(h.at)} ${h.outcome} [${h.fingerprint}]`).join(' · ')}
        </Text>
      </Stack>
    </Box>
  );
}

// ---------------------------------------------------------------- linked context (Teamwork Graph)

interface LinkedContextView {
  source: 'teamwork-graph' | 'jira-links';
  note: string;
  items: { title: string; ari?: string; issueKey?: string; role?: string }[];
}

function LinkedContext({ ctx }: { ctx: LinkedContextView }) {
  return (
    <Stack space="space.075">
      <Inline space="space.075">
        <Lozenge appearance={ctx.source === 'teamwork-graph' ? 'success' : 'default'}>{ctx.source === 'teamwork-graph' ? 'Teamwork Graph' : 'Jira links fallback'}</Lozenge>
        <Text size="small">{ctx.note}</Text>
      </Inline>
      {ctx.items.map((it, i) => (
        <Inline key={i} space="space.075">
          <Lozenge>{it.role ?? 'other'}</Lozenge>
          {it.issueKey ? <IssueLink k={it.issueKey}>{it.title}</IssueLink> : <Text>{it.title}</Text>}
        </Inline>
      ))}
    </Stack>
  );
}

interface SimView {
  realOutcome: string;
  simulatedOutcome: string;
  missed: string[];
  note: string;
}
type FollowupPreview =
  | { available: false; reason: string }
  | { available: true; existing?: string; summary: string; paragraphs: string[]; ownerLabel: string; assigneeConfigured: boolean };

// ---------------------------------------------------------------- Screen B: decision editor

const ROLE_OPTIONS = Object.entries(ROLE_LABEL).map(([value, label]) => ({ value, label }));

function formFromRule(r: DecisionRule | undefined, issueKey?: string) {
  return {
    ruleId: r?.ruleId ?? (issueKey ?? 'DEC-NEW').replace(/[^A-Za-z0-9._-]/g, '-'),
    modelFamily: r?.appliesWhen.modelFamily ?? 'PathScore',
    preprocessing: r?.appliesWhen.preprocessing ?? 'stain-norm-v2',
    scanner: r?.appliesWhen.supportedScannersContain ?? 'B',
    sliceScanner: r?.requires.slice.scanner ?? 'B',
    sliceStain: r?.requires.slice.stain ?? 'weak',
    minimumPercent: r ? String(r.requires.minimumBasisPoints / 100) : '85',
    minimumReferencePositives: String(r?.requires.minimumReferencePositives ?? 100),
    evaluationSet: r?.requires.evaluationSet ?? 'LOCK-07',
    protocol: r?.requires.protocol ?? 'EVAL-2',
    ownerRole: r?.ownerRole ?? 'validation-lead',
    rationale: r?.rationale ?? '',
  };
}

function previewOf(f: ReturnType<typeof formFromRule>): string {
  const m = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(f.minimumPercent.trim());
  const bp = m ? Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0') || 0) : NaN;
  if (!Number.isFinite(bp)) return 'Enter a minimum recall such as 85.';
  const slice: Record<string, string> = {};
  if (f.sliceScanner.trim()) slice.scanner = f.sliceScanner.trim();
  if (f.sliceStain.trim()) slice.stain = f.sliceStain.trim();
  return rulePreview({
    appliesWhen: { modelFamily: f.modelFamily || undefined, preprocessing: f.preprocessing || undefined, supportedScannersContain: f.scanner || undefined },
    requires: { metric: 'tumour_nucleus_recall', slice, minimumBasisPoints: bp, minimumReferencePositives: Number(f.minimumReferencePositives) || 0, evaluationSet: f.evaluationSet, protocol: f.protocol },
    ownerRole: f.ownerRole,
  });
}

function DecisionEditor({ ed, busy, run }: { ed: RuleEditorView; busy: boolean; run: RunFn }) {
  const [open, setOpen] = useState(Boolean(ed.rule));
  const [form, setForm] = useState(formFromRule(ed.rule, ed.issueKey));
  const [why, setWhy] = useState('');
  const [showHistory, setShowHistory] = useState(false);
  useEffect(() => setForm(formFromRule(ed.rule, ed.issueKey)), [ed.rule?.revision]);
  const set = (k: keyof typeof form) => (e: { target: { value?: unknown } }) => setForm({ ...form, [k]: String(e.target.value ?? '') });

  if (!open) {
    return (
      <Box xcss={card}>
        <Stack space="space.100">
          <Heading size="xsmall">Turn this decision into a future check</Heading>
          <Text>If this work item records a rejection or concern, capture the condition, the evidence required and the owner. eezo will apply it to every future candidate that matches.</Text>
          <Button appearance="primary" onClick={() => setOpen(true)}>
            Use as a future check
          </Button>
        </Stack>
      </Box>
    );
  }
  const r = ed.rule;
  const field = (k: keyof typeof form, label: string, width?: number) => (
    <Stack>
      <Label labelFor={k}>{label}</Label>
      <Textfield id={k} value={form[k]} onChange={set(k)} width={width} isDisabled={busy} />
    </Stack>
  );
  return (
    <Box xcss={card}>
      <Stack space="space.150">
        <Inline space="space.100" alignBlock="center">
          <Heading size="xsmall">Decision rule {r ? `${r.ruleId} · revision ${r.revision}` : '(new)'}</Heading>
          {r && <Lozenge appearance={r.state === 'active' ? 'success' : r.state === 'retired' ? 'removed' : 'default'}>{r.state}</Lozenge>}
        </Inline>
        {r && (
          <Text size="small">
            Last changed by {r.updatedBy ?? 'unknown'} on {when(r.updatedAt)}. {r.rationale}
          </Text>
        )}
        <Text>
          <Strong>Applies when</Strong>
        </Text>
        <Inline space="space.100" shouldWrap>
          {field('ruleId', 'Rule ID', 120)}
          {field('modelFamily', 'Model family', 140)}
          {field('preprocessing', 'Preprocessing step present', 160)}
          {field('scanner', 'Supported scanners include', 80)}
        </Inline>
        <Text>
          <Strong>Requires</Strong>
        </Text>
        <Inline space="space.100" shouldWrap>
          {field('sliceScanner', 'Subgroup scanner', 80)}
          {field('sliceStain', 'Subgroup stain', 90)}
          {field('minimumPercent', 'Minimum recall %', 90)}
          {field('minimumReferencePositives', 'Min. reference positives', 90)}
          {field('evaluationSet', 'Locked evaluation set', 110)}
          {field('protocol', 'Protocol', 90)}
        </Inline>
        <Stack>
          <Label labelFor="owner">Owner for missing evidence</Label>
          <Select inputId="owner" options={ROLE_OPTIONS} value={ROLE_OPTIONS.find((o) => o.value === form.ownerRole)} onChange={(o: { value: string }) => setForm({ ...form, ownerRole: o.value })} />
        </Stack>
        <SectionMessage appearance="information" title="Plain-English preview">
          <Text>{previewOf(form)}</Text>
        </SectionMessage>
        <Stack>
          <Label labelFor="why">Rationale for this revision (required)</Label>
          <TextArea id="why" value={why} onChange={(e) => setWhy(e.target.value)} />
        </Stack>
        <ButtonGroup>
          <Button isDisabled={busy} onClick={() => run('saveRule', { form, state: 'draft', rationale: why })}>
            Save as draft
          </Button>
          <Button appearance="primary" isDisabled={busy || !ed.canActivate} onClick={() => run('saveRule', { form, state: 'active', rationale: why })}>
            {r?.state === 'active' ? 'Save active revision' : 'Confirm and activate'}
          </Button>
          {r && r.state === 'active' && (
            <Button appearance="danger" isDisabled={busy || !ed.canActivate} onClick={() => run('setRuleState', { state: 'retired', rationale: why })}>
              Retire rule
            </Button>
          )}
        </ButtonGroup>
        {!ed.canActivate && <Text size="small">Only a project administrator can activate, revise or retire a rule. You can save a draft for review.</Text>}
        <Text size="small">Changing an active rule marks every assessment that used it as stale until it is rechecked. Rovo cannot activate or change rules.</Text>
        {ed.history.length > 0 && (
          <Stack space="space.050">
            <Toggle id="hist" isChecked={showHistory} onChange={() => setShowHistory(!showHistory)} label="Show revision history" />
            {showHistory &&
              ed.history.map((h, i) => (
                <Text key={i} size="small">
                  r{h.revision} · {h.state} · {when(h.updatedAt)} · {h.updatedBy ?? '—'} — {h.rationale ?? ''}
                </Text>
              ))}
          </Stack>
        )}
      </Stack>
    </Box>
  );
}

// ---------------------------------------------------------------- setup

function Setup({ view, busy, run }: { view: PanelView; busy: boolean; run: RunFn }) {
  const [confirm, setConfirm] = useState('');
  const [showReset, setShowReset] = useState(false);
  return (
    <Box xcss={card}>
      <Stack space="space.100">
        <Heading size="xsmall">Sample project</Heading>
        {!view.setupDone ? (
          <Text>Create synthetic digital-pathology release items in this project: a baseline, the October rejection DEC-4, three candidates and their model cards. No real patient data, images or model weights are used.</Text>
        ) : (
          <Text>The sample is loaded in {view.projectKey}. Open candidate A to start.</Text>
        )}
        {view.sampleLinks && (
          <Inline space="space.100" shouldWrap>
            {view.sampleLinks.map((l) => (
              <IssueLink key={l.key} k={l.issueKey}>
                {`${l.issueKey} · ${l.label}`}
              </IssueLink>
            ))}
          </Inline>
        )}
        <ButtonGroup>
          <Button appearance={view.setupDone ? 'default' : 'primary'} isDisabled={busy} onClick={() => run('loadSample', {}, () => run('getPanel'))}>
            {view.setupDone ? 'Reopen sample project' : 'Load sample project'}
          </Button>
          {view.setupDone && (
            <Button appearance="subtle" onClick={() => setShowReset(!showReset)}>
              Reset sample data…
            </Button>
          )}
        </ButtonGroup>
        {showReset && (
          <Inline space="space.100" alignBlock="end">
            <Stack>
              <Label labelFor="confirm">Type RESET to restore the synthetic evidence and DEC-4 (work items are kept)</Label>
              <Textfield id="confirm" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
            </Stack>
            <Button appearance="danger" isDisabled={busy || confirm !== 'RESET'} onClick={() => run('resetSample', { confirmation: confirm })}>
              Reset
            </Button>
          </Inline>
        )}
      </Stack>
    </Box>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
