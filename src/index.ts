import Resolver from '@forge/resolver';
import { linkedContext } from './backend/graph';
import {
  attachRun,
  changeTrainingData,
  compare,
  editCombined,
  followupCreate,
  followupPreview,
  friendlyError,
  getPanel,
  listRules,
  loadSample,
  recheck,
  resetSample,
  saveRule,
  setRuleState,
  simulateWithout,
  type Ctx,
  type RuleForm,
} from './backend/service';

export { checkRelease, compareReleases, explainDecision } from './backend/rovo';

const resolver = new Resolver();

interface ReqContext {
  accountId?: string;
  cloudId?: string;
  extension?: { issue?: { id?: string | number; key?: string }; project?: { id?: string | number; key?: string } };
}

function ctxOf(req: { context: unknown }): Ctx {
  const c = req.context as ReqContext;
  const projectId = c.extension?.project?.id;
  if (!projectId) throw new Error('eezo needs a Jira project context.');
  return {
    accountId: c.accountId ?? 'unknown',
    cloudId: c.cloudId,
    issueId: c.extension?.issue?.id !== undefined ? String(c.extension.issue.id) : undefined,
    issueKey: c.extension?.issue?.key,
    projectId: String(projectId),
    projectKey: c.extension?.project?.key,
  };
}

type Handler = (ctx: Ctx, payload: Record<string, unknown>) => Promise<unknown>;

function define(name: string, fn: Handler) {
  resolver.define(name, async (req) => {
    try {
      return { ok: true, data: await fn(ctxOf(req), (req.payload ?? {}) as Record<string, unknown>) };
    } catch (e) {
      return { ok: false, error: friendlyError(e) };
    }
  });
}

const num = (v: unknown) => (typeof v === 'number' ? v : Number(String(v ?? '').trim()));

define('getPanel', (ctx) => getPanel(ctx));
define('loadSample', (ctx) => loadSample(ctx));
define('resetSample', (ctx, p) => resetSample(ctx, String(p.confirmation ?? '')));
define('recheck', (ctx) => recheck(ctx));
define('editCombined', (ctx, p) =>
  editCombined(ctx, p.remove ? null : { detected: num(p.detected), referencePositives: num(p.referencePositives) }),
);
define('attachRun', (ctx, p) => attachRun(ctx, p.fromKey ? String(p.fromKey) : null));
define('changeTrainingData', (ctx, p) => changeTrainingData(ctx, String(p.dataset ?? '')));
define('compare', (ctx, p) => compare(ctx, p.otherKey ? String(p.otherKey) : undefined));
define('simulate', (ctx, p) => simulateWithout(ctx, String(p.ruleId ?? 'DEC-4')));
define('followupPreview', (ctx) => followupPreview(ctx));
define('followupCreate', (ctx) => followupCreate(ctx));
define('saveRule', (ctx, p) => saveRule(ctx, p.form as RuleForm, (p.state as 'draft' | 'active' | 'retired') ?? 'draft', String(p.rationale ?? '')));
define('setRuleState', (ctx, p) => setRuleState(ctx, p.state as 'active' | 'retired', String(p.rationale ?? '')));
define('listRules', (ctx) => listRules(ctx.projectId));
define('linkedContext', async (ctx) => {
  if (!ctx.issueId) throw new Error('Open a work item.');
  return linkedContext(ctx.cloudId, ctx.issueId);
});

export const handler = resolver.getDefinitions();
