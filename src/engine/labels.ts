import { bpLabel, describeSlice } from './evaluate';
import type { DecisionRule } from './types';

export const ROLE_LABEL: Record<string, string> = {
  'validation-lead': 'Validation lead',
  'ml-lead': 'ML lead',
  'quality-reviewer': 'Quality reviewer',
  'data-steward': 'Data steward',
};

/** Plain-English preview shown to the reviewer before a rule is activated. */
export function rulePreview(r: Pick<DecisionRule, 'appliesWhen' | 'requires' | 'ownerRole'>): string {
  const w = r.appliesWhen;
  const cond: string[] = [];
  if (w.preprocessing) cond.push(`using ${w.preprocessing.replace(/^stain-norm-v(\d+)$/, 'stain normalization v$1')}`);
  if (w.supportedScannersContain) cond.push(`on Scanner ${w.supportedScannersContain}`);
  return (
    `For ${w.modelFamily ?? 'any model'} releases${cond.length ? ' ' + cond.join(' ') : ''}, require ${describeSlice(r.requires.slice)} recall of at least ${bpLabel(r.requires.minimumBasisPoints)} ` +
    `(with at least ${r.requires.minimumReferencePositives} reference positives) on the locked evaluation set ${r.requires.evaluationSet} under protocol ${r.requires.protocol}. ` +
    `Ask the ${(ROLE_LABEL[r.ownerRole] ?? r.ownerRole).toLowerCase()} to resolve missing evidence.`
  );
}
