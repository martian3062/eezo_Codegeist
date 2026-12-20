import { kvs } from '@forge/kvs';
import type { Assessment, Candidate, ChangePlan, DecisionRule, LineageRecord, ModelCard, ReleasePolicy, ValidationRun } from '../engine/types';
import type { SampleRelease, SyntheticSpec } from '../engine/sample';

// All keys are scoped to the installation (Forge KVS) and to a Jira project id.

export interface IssueRef {
  id: string;
  key: string;
}

export interface ProjectConfig {
  projectId: string;
  projectKey: string;
  policy: ReleasePolicy;
  plan: ChangePlan;
  roles: Record<string, string | undefined>; // role → accountId (synthetic assignment for the demo)
  sample?: {
    issues: Record<string, IssueRef>; // BASE, A, B, C, DEC-4, MC-30, MC-31, MC-40
    createdAt: string;
    createdBy: string;
  };
}

export interface ReleaseState {
  key: SampleRelease['key'];
  issue: IssueRef;
  candidate: Candidate;
  spec: SyntheticSpec;
  run: ValidationRun; // this release's own run
  lineage: LineageRecord;
  modelCard?: ModelCard;
  description: string;
}

export interface RuleRegister {
  rules: DecisionRule[]; // current revision of every rule
  history: DecisionRule[]; // every saved revision, newest last
}

export interface SavedAssessment {
  id: string;
  releaseKey: string;
  at: string;
  actor: string;
  outcome: Assessment['outcome'];
  fingerprint: string;
  dependencies: Assessment['dependencies'];
  findings: Assessment['findings'];
  ruleMatches: Assessment['ruleMatches'];
  headline: Assessment['headline'];
  inputs: {
    runId?: string;
    combined?: { detected: number; referencePositives: number } | null;
    trainingDataset?: string;
    artifactId?: string;
  };
}

export interface IssueIndex {
  projectId: string;
  kind: 'release' | 'decision' | 'card';
  ref: string; // release key, rule id or card ref
}

const k = {
  config: (pid: string) => `p:${pid}:config`,
  rules: (pid: string) => `p:${pid}:rules`,
  release: (pid: string, key: string) => `p:${pid}:rel:${key}`,
  assessments: (pid: string, key: string) => `p:${pid}:asmt:${key}`,
  followup: (pid: string, key: string, ruleId: string, rev: number) => `p:${pid}:fu:${key}:${ruleId}:${rev}`,
  issue: (issueId: string) => `issue:${issueId}`,
};

export const store = {
  getConfig: (pid: string) => kvs.get<ProjectConfig>(k.config(pid)),
  setConfig: (c: ProjectConfig) => kvs.set(k.config(c.projectId), c),

  getRules: async (pid: string): Promise<RuleRegister> => (await kvs.get<RuleRegister>(k.rules(pid))) ?? { rules: [], history: [] },
  setRules: (pid: string, r: RuleRegister) => kvs.set(k.rules(pid), r),

  getRelease: (pid: string, key: string) => kvs.get<ReleaseState>(k.release(pid, key)),
  setRelease: (pid: string, r: ReleaseState) => kvs.set(k.release(pid, r.key), r),

  getAssessments: async (pid: string, key: string): Promise<SavedAssessment[]> => (await kvs.get<SavedAssessment[]>(k.assessments(pid, key))) ?? [],
  addAssessment: async (pid: string, key: string, a: SavedAssessment) => {
    const list = (await kvs.get<SavedAssessment[]>(k.assessments(pid, key))) ?? [];
    list.push(a);
    // keep the most recent 15 to stay well under the KVS value limit
    await kvs.set(k.assessments(pid, key), list.slice(-15));
  },
  clearAssessments: (pid: string, key: string) => kvs.delete(k.assessments(pid, key)),

  getFollowup: (pid: string, key: string, ruleId: string, rev: number) => kvs.get<IssueRef>(k.followup(pid, key, ruleId, rev)),
  setFollowup: (pid: string, key: string, ruleId: string, rev: number, ref: IssueRef) => kvs.set(k.followup(pid, key, ruleId, rev), ref),

  getIssueIndex: (issueId: string) => kvs.get<IssueIndex>(k.issue(issueId)),
  setIssueIndex: (issueId: string, v: IssueIndex) => kvs.set(k.issue(issueId), v),
};
