// eezo decision engine — typed inputs and outputs.
// The engine is pure: no Forge, Jira or network calls. The same function backs
// the Jira panel, the Rovo actions and the unit tests.

export type Slice = Record<string, string>; // {} means the overall population

export interface Observation {
  metric: string;
  slice: Slice;
  detected: number;
  referencePositives: number;
}

export interface ValidationRun {
  runId: string;
  artifactId: string;
  evaluationSet: string;
  protocol: string;
  baselineRunId?: string;
  completedAt: string; // ISO timestamp
  observations: Observation[];
  version: number; // evidence version, bumped on every edit
}

export interface LineageRecord {
  ref: string;
  artifactId: string;
  trainingDataset: string;
  preprocessing: string[];
  version: number;
}

export interface ModelCard {
  ref: string; // Jira issue key of the documentation record, or a page reference
  artifactId: string;
  runId: string;
  reviewed: boolean;
  revisedAt: string; // ISO timestamp of the reviewed revision
  version: number;
}

export interface Candidate {
  releaseKey: string; // e.g. "A"
  label: string; // e.g. "PathScore v3.0"
  modelFamily?: string;
  version: string;
  artifactId?: string;
  changeType?: string; // e.g. "bounded-retrain", "new-architecture"
  trainingDataset?: string;
  preprocessing?: string[];
  supportedScanners?: string[];
  runId?: string;
  lineageRef?: string;
  modelCardRef?: string;
  baselineRunId?: string;
}

export interface ChangePlan {
  id: string;
  revision: number;
  allowedChangeTypes: string[];
  modelFamily: string;
}

export interface ReleasePolicy {
  revision: number;
  metric: string;
  lockedEvaluationSet: string;
  protocol: string;
  overallMinimumBasisPoints: number; // 8800
  maxOverallDeclineBasisPoints: number; // 200
  scannerMinimumBasisPoints: number; // 8000
  standardScanners: string[]; // ["A", "B"]
}

export type RuleState = 'draft' | 'active' | 'retired';

export interface DecisionRule {
  ruleId: string;
  revision: number;
  state: RuleState;
  appliesWhen: {
    modelFamily?: string;
    preprocessing?: string;
    supportedScannersContain?: string;
  };
  requires: {
    metric: string;
    slice: Slice;
    minimumBasisPoints: number;
    minimumReferencePositives: number;
    evaluationSet: string;
    protocol: string;
  };
  ownerRole: string;
  decisionRef: string; // alias, e.g. "DEC-4"
  decisionIssueKey?: string; // real Jira key returned at setup
  rationale?: string;
  updatedBy?: string;
  updatedAt?: string;
}

/** Whether the requesting user can open each referenced source. Missing key = unknown → treated as accessible-unknown. */
export type SourceAccess = Record<string, boolean>;

export interface AssessmentInput {
  candidate: Candidate;
  run?: ValidationRun;
  baselineRun?: ValidationRun;
  lineage?: LineageRecord;
  modelCard?: ModelCard;
  plan?: ChangePlan;
  policy: ReleasePolicy;
  rules: DecisionRule[];
  sourceAccess?: SourceAccess;
  /** Optional read-only simulation: rule IDs to exclude. Never persisted as a real assessment. */
  simulateExcludeRules?: string[];
}

export type CheckStatus = 'pass' | 'fail' | 'missing' | 'scope' | 'not-applicable';

export type Outcome = 'SCOPE_REVIEW' | 'HOLD' | 'EVIDENCE_MISSING' | 'READY_FOR_HUMAN_REVIEW';

export interface Finding {
  checkId: 'G1' | 'G2' | 'G3' | 'G4' | 'G5' | 'G6';
  subId?: string; // e.g. rule id for G5 findings
  title: string;
  status: CheckStatus;
  observed: string;
  expected: string;
  reasonCodes: string[];
  sources: string[]; // safe source references only
  ownerRole: string;
  nextAction?: string;
}

export interface RuleMatch {
  ruleId: string;
  revision: number;
  applies: boolean | 'unresolved';
  matchedFields: { field: string; expected: string; actual: string | undefined; matched: boolean | 'unknown' }[];
}

export interface Assessment {
  outcome: Outcome;
  findings: Finding[];
  ruleMatches: RuleMatch[];
  headline: {
    overall?: { detected: number; referencePositives: number };
    baselineOverall?: { detected: number; referencePositives: number };
  };
  fingerprint: string;
  dependencies: Record<string, string | number>;
  simulated: boolean;
}
