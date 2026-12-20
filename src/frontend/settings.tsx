import React, { useEffect, useState } from 'react';
import ForgeReconciler, { DynamicTable, Heading, Link, Lozenge, SectionMessage, Spinner, Stack, Text } from '@forge/react';
import { invoke } from '@forge/bridge';
import type { DecisionRule } from '../engine/types';

type RuleRow = DecisionRule & { preview: string };
type Result<T> = { ok: true; data: T } | { ok: false; error: string };

function App() {
  const [rules, setRules] = useState<RuleRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    (invoke('listRules') as Promise<Result<RuleRow[]>>).then((r) => (r.ok ? setRules(r.data) : setError(r.error)));
  }, []);
  if (error) return <SectionMessage appearance="error"><Text>{error}</Text></SectionMessage>;
  if (!rules) return <Spinner label="Loading rules" />;
  return (
    <Stack space="space.200">
      <Heading size="medium">eezo rule register</Heading>
      <Text>
        Each rule began as a reviewer’s decision on a Jira work item. Open the decision to revise or retire it; only a project administrator can activate, revise or retire a rule, and every revision is recorded with its rationale.
      </Text>
      {rules.length === 0 ? (
        <SectionMessage appearance="information" title="No rules yet">
          <Text>Open any work item that records a rejection and choose “Use as a future check”, or load the sample project from the eezo panel.</Text>
        </SectionMessage>
      ) : (
        <DynamicTable
          head={{
            cells: [
              { key: 'id', content: 'Rule' },
              { key: 'state', content: 'State' },
              { key: 'rev', content: 'Revision' },
              { key: 'text', content: 'Requirement' },
              { key: 'src', content: 'Decision' },
            ],
          }}
          rows={rules.map((r) => ({
            key: r.ruleId,
            cells: [
              { key: 'id', content: <Text>{r.ruleId}</Text> },
              { key: 'state', content: <Lozenge appearance={r.state === 'active' ? 'success' : r.state === 'retired' ? 'removed' : 'default'}>{r.state}</Lozenge> },
              { key: 'rev', content: <Text>{`r${r.revision}`}</Text> },
              { key: 'text', content: <Text>{r.preview}</Text> },
              { key: 'src', content: r.decisionIssueKey ? <Link href={`/browse/${r.decisionIssueKey}`}>{r.decisionIssueKey}</Link> : <Text>—</Text> },
            ],
          }))}
        />
      )}
    </Stack>
  );
}

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
