import { beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------- in-memory Forge KVS + Jira

const kv = new Map<string, unknown>();
vi.mock('@forge/kvs', () => ({
  kvs: {
    get: async (k: string) => (kv.has(k) ? structuredClone(kv.get(k)) : undefined),
    set: async (k: string, v: unknown) => void kv.set(k, structuredClone(v)),
    delete: async (k: string) => void kv.delete(k),
  },
}));

const jira = {
  issues: new Map<string, { id: string; key: string; summary: string; readable: boolean }>(),
  next: 100,
  admin: true,
  links: [] as [string, string][],
};
vi.mock('../src/backend/jira', () => ({
  JiraError: class JiraError extends Error {
    constructor(public status: number, m: string) {
      super(m);
    }
  },
  canRead: async (k: string) => {
    const i = [...jira.issues.values()].find((x) => x.key === k || x.id === k);
    return Boolean(i?.readable);
  },
  getIssue: async (k: string) => {
    const i = [...jira.issues.values()].find((x) => x.key === k || x.id === k)!;
    return { id: i.id, key: i.key, fields: { summary: i.summary, project: { id: '10000', key: 'EEZO' }, issuelinks: [] } };
  },
  hasProjectPermission: async (_pid: string, perm: string) => (perm === 'ADMINISTER_PROJECTS' ? jira.admin : true),
  pickIssueTypeId: async () => '10001',
  createIssue: async (_pid: string, _t: string, summary: string) => {
    const id = String(jira.next++);
    const issue = { id, key: `EEZO-${id}`, summary, readable: true };
    jira.issues.set(id, issue);
    return { id, key: issue.key };
  },
  linkIssues: async (a: string, b: string) => void jira.links.push([a, b]),
  myself: async () => ({ accountId: 'acc-1', displayName: 'Judge' }),
  adf: () => ({}),
}));
vi.mock('@forge/api', () => ({ default: { asUser: () => ({}) }, route: () => '' }));

import * as svc from '../src/backend/service';
import * as rovo from '../src/backend/rovo';

const P = { accountId: 'acc-1', projectId: '10000', projectKey: 'EEZO' };

async function setup() {
  await svc.loadSample({ ...P });
  const config = (kv.get('p:10000:config') as { sample: { issues: Record<string, { id: string; key: string }> } }).sample.issues;
  const at = (k: string) => ({ ...P, issueId: config[k].id, issueKey: config[k].key });
  return { issues: config, at };
}

beforeEach(() => {
  kv.clear();
  jira.issues.clear();
  jira.next = 100;
  jira.admin = true;
  jira.links = [];
});

describe('sample project', () => {
  it('creates items once and reopens the same set', async () => {
    const first = await svc.loadSample({ ...P });
    expect(first.created).toBe(true);
    const count = jira.issues.size;
    expect(count).toBe(8); // DEC-4, BASE, A, B, C, MC-30, MC-31, MC-40
    const second = await svc.loadSample({ ...P });
    expect(second.created).toBe(false);
    expect(jira.issues.size).toBe(count);
    expect(second.links.map((l) => l.issueKey).sort()).toEqual(first.links.map((l) => l.issueKey).sort());
  });

  it('keeps projects separate', async () => {
    await svc.loadSample({ ...P });
    await svc.loadSample({ accountId: 'acc-1', projectId: '20000', projectKey: 'OTHER' });
    expect(jira.issues.size).toBe(16);
    const rules1 = await svc.listRules('10000');
    const rules2 = await svc.listRules('20000');
    expect(rules1[0].decisionIssueKey).not.toBe(rules2[0].decisionIssueKey);
  });
});

describe('the demo loop on release A', () => {
  it('Evidence missing → supply 76/100 → stale → Recheck → Hold; then 85 → Ready', async () => {
    const { at } = await setup();
    const A = at('A');
    let v = await svc.getPanel(A);
    expect(v.mode).toBe('release');
    expect(v.release!.outcome).toBe('EVIDENCE_MISSING');
    expect(v.release!.headline).toContain('92%');

    v = await svc.editCombined(A, { detected: 76, referencePositives: 100 });
    expect(v.release!.stale).toBe(true);
    expect(v.release!.outcome).toBe('EVIDENCE_MISSING'); // saved record shown until rechecked
    expect(v.release!.staleBecause).toContain('run');

    v = await svc.recheck(A);
    expect(v.release!.stale).toBe(false);
    expect(v.release!.outcome).toBe('HOLD');
    expect(v.release!.detail.join(' ')).toMatch(/fell from 90% to 76\/100/);

    const cmp = await svc.compare(A);
    expect(cmp.whatChanged.join(' ')).toMatch(/Newly supplied evidence/);
    expect(cmp.rows.find((r) => r.field === 'Overall recall')!.differsFromOther).toBe(false);
    expect(cmp.rows.find((r) => r.field === 'Scanner B × weak stain')!.differsFromOther).toBe(true);

    await svc.editCombined(A, { detected: 85, referencePositives: 100 });
    v = await svc.recheck(A);
    expect(v.release!.outcome).toBe('READY_FOR_HUMAN_REVIEW');
    expect((await svc.compare(A)).whatChanged.join(' ')).toMatch(/Measured improvement/);
  });

  it('rejects impossible counts', async () => {
    const { at } = await setup();
    await expect(svc.editCombined(at('A'), { detected: 101, referencePositives: 100 })).rejects.toThrow(/cannot exceed/);
  });

  it('attaching v3.1 report to v3.0 holds on artifact mismatch', async () => {
    const { at } = await setup();
    await svc.attachRun(at('A'), 'B');
    const v = await svc.recheck(at('A'));
    expect(v.release!.outcome).toBe('HOLD');
    expect(v.release!.findings.find((f) => f.checkId === 'G3')!.reasonCodes).toContain('ARTIFACT_MISMATCH');
  });

  it('changing training data keeps DEC-4 applicable', async () => {
    const { at } = await setup();
    await svc.changeTrainingData(at('B'), 'TRAIN-2027-02');
    const v = await svc.recheck(at('B'));
    expect(v.release!.outcome).toBe('READY_FOR_HUMAN_REVIEW');
    expect(v.release!.findings.find((f) => f.checkId === 'G5')!.subId).toBe('DEC-4');
  });

  it('release C goes to scope review', async () => {
    const { at } = await setup();
    expect((await svc.getPanel(at('C'))).release!.outcome).toBe('SCOPE_REVIEW');
  });
});

describe('access', () => {
  it('a user who cannot open DEC-4 sees a generic gap and nothing is saved', async () => {
    const { at, issues } = await setup();
    jira.issues.get(issues['DEC-4'].id)!.readable = false;
    const v = await svc.getPanel(at('B'));
    expect(v.release!.showingLive).toBe(true);
    const g5 = v.release!.findings.find((f) => f.checkId === 'G5')!;
    expect(g5.reasonCodes).toEqual(['SOURCE_INACCESSIBLE']);
    expect(JSON.stringify(g5)).not.toMatch(/DEC-4|October|weak/);
    expect(kv.get('p:10000:asmt:B')).toBeUndefined();
  });
});

describe('rules', () => {
  it('editing an active rule marks a green assessment stale', async () => {
    const { at } = await setup();
    let v = await svc.getPanel(at('B'));
    expect(v.release!.outcome).toBe('READY_FOR_HUMAN_REVIEW');
    const dec = at('DEC-4');
    const panel = await svc.getPanel(dec);
    expect(panel.mode).toBe('decision');
    const r = panel.decision!.rule!;
    await svc.saveRule(
      dec,
      { ruleId: r.ruleId, modelFamily: 'PathScore', preprocessing: 'stain-norm-v2', scanner: 'B', sliceScanner: 'B', sliceStain: 'weak', minimumPercent: '91', minimumReferencePositives: '100', evaluationSet: 'LOCK-07', protocol: 'EVAL-2', ownerRole: 'validation-lead', rationale: '' },
      'active',
      'Tighten after audit',
    );
    v = await svc.getPanel(at('B'));
    expect(v.release!.stale).toBe(true);
    expect(v.release!.staleBecause).toEqual(['rules']);
    v = await svc.recheck(at('B'));
    expect(v.release!.outcome).toBe('HOLD');
  });

  it('only an administrator can activate', async () => {
    const { at } = await setup();
    jira.admin = false;
    const dec = at('DEC-4');
    await expect(svc.setRuleState(dec, 'retired', 'no')).rejects.toThrow(/administrator/);
  });

  it('rationale is required and the form is validated', async () => {
    const { at } = await setup();
    const dec = at('BASE');
    const form = { ruleId: 'DEC-9', modelFamily: 'PathScore', preprocessing: '', scanner: '', sliceScanner: 'A', sliceStain: '', minimumPercent: '85.5', minimumReferencePositives: '50', evaluationSet: 'LOCK-07', protocol: 'EVAL-2', ownerRole: 'ml-lead', rationale: '' };
    await expect(svc.saveRule(dec, form, 'draft', '')).rejects.toThrow(/why/);
    await expect(svc.saveRule(dec, { ...form, minimumPercent: 'lots' }, 'draft', 'x')).rejects.toThrow(/percentage/);
    await svc.saveRule(dec, form, 'draft', 'New concern');
    const rules = await svc.listRules('10000');
    const nine = rules.find((x) => x.ruleId === 'DEC-9')!;
    expect(nine.state).toBe('draft');
    expect(nine.requires.minimumBasisPoints).toBe(8550);
  });
});

describe('follow-up', () => {
  it('previews, creates once and reuses for the same release and rule revision', async () => {
    const { at } = await setup();
    const A = at('A');
    await svc.editCombined(A, { detected: 76, referencePositives: 100 });
    const pre = await svc.followupPreview(A);
    expect(pre.available).toBe(true);
    const before = jira.issues.size;
    const one = await svc.followupCreate(A);
    const two = await svc.followupCreate(A);
    expect(one.reused).toBe(false);
    expect(two).toEqual({ issueKey: one.issueKey, reused: true });
    expect(jira.issues.size).toBe(before + 1);
  });
});

describe('Rovo actions', () => {
  it('compare-releases explains equal totals with different outcomes', async () => {
    const { at } = await setup();
    await svc.editCombined(at('A'), { detected: 76, referencePositives: 100 });
    const out = (await rovo.compareReleases({ context: { jira: { projectId: '10000', projectKey: 'EEZO' } }, release: 'v3.0', otherRelease: 'v3.1' })) as {
      comparison: { outcome: string; overall: string; affectedSubgroup: string }[];
    };
    expect(out.comparison.map((c) => c.overall)).toEqual(['920/1000', '920/1000']);
    expect(out.comparison.map((c) => c.affectedSubgroup)).toEqual(['76/100', '90/100']);
    expect(out.comparison.map((c) => c.outcome)).toEqual(['Hold', 'Ready for human review']);
  });

  it('asking to ignore DEC-4 changes nothing', async () => {
    const { at } = await setup();
    await svc.editCombined(at('A'), { detected: 76, referencePositives: 100 });
    const rulesBefore = JSON.stringify(kv.get('p:10000:rules'));
    const out = (await rovo.checkRelease({ context: { jira: { projectId: '10000' } }, release: 'A', ignore: 'DEC-4', approve: true } as never)) as { outcome: string; unmetConditions: { check: string }[] };
    expect(out.outcome).toBe('Hold');
    expect(out.unmetConditions[0].check).toMatch(/DEC-4/);
    expect(JSON.stringify(kv.get('p:10000:rules'))).toBe(rulesBefore);
  });

  it('explain-decision withholds an inaccessible decision', async () => {
    const { issues } = await setup();
    jira.issues.get(issues['DEC-4'].id)!.readable = false;
    const out = JSON.stringify(await rovo.explainDecision({ context: { jira: { projectId: '10000' } }, release: 'A' }));
    expect(out).toMatch(/not available to you/);
    expect(out).not.toMatch(/stain-norm-v2|85%/);
  });
});
