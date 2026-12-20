import api from '@forge/api';
import { getIssue } from './jira';

export interface LinkedItem {
  title: string;
  ari?: string;
  issueKey?: string;
  role?: 'decision' | 'model-card' | 'release' | 'follow-up' | 'other';
}

export interface LinkedContext {
  source: 'teamwork-graph' | 'jira-links';
  note: string;
  items: LinkedItem[];
  pages: number;
}

const QUERY = `query eezo_linkedWorkItems($workItemAri: ID!, $after: String) {
  jiraWorkItemHierarchy(id: $workItemAri, kinds: [LINKED], first: 25, after: $after) {
    edges { node { ... on JiraWorkItem { id title } } }
    pageInfo { hasNextPage endCursor }
  }
}`;

function classify(title: string): LinkedItem['role'] {
  if (/DEC-\d+|Rejected/i.test(title)) return 'decision';
  if (/Model card/i.test(title)) return 'model-card';
  if (/^\[eezo\] /.test(title)) return 'follow-up';
  if (/PathScore v\d/i.test(title)) return 'release';
  return 'other';
}

/** The Jira work item ARI. Teamwork Graph expects an ARI rather than a human-readable issue key. */
export function workItemAri(cloudId: string, issueId: string): string {
  return `ari:cloud:jira:${cloudId}:issue/${issueId}`;
}

async function viaGraph(cloudId: string, issueId: string): Promise<LinkedContext> {
  const items: LinkedItem[] = [];
  let after: string | null = null;
  let pages = 0;
  do {
    const res = await api.asUser().requestTeamworkGraph(QUERY, { workItemAri: workItemAri(cloudId, issueId), after });
    const body = (await res.json()) as {
      data?: { jiraWorkItemHierarchy?: { edges: { node?: { id?: string; title?: string } }[]; pageInfo: { hasNextPage: boolean; endCursor?: string } } };
      errors?: { message: string }[];
    };
    if (!res.ok || body.errors?.length || !body.data?.jiraWorkItemHierarchy) {
      throw new Error(`graph: ${res.status} ${body.errors?.map((e) => e.message).join('; ') ?? 'no data'}`);
    }
    const conn = body.data.jiraWorkItemHierarchy;
    for (const e of conn.edges) {
      if (e.node?.title) items.push({ title: e.node.title, ari: e.node.id, role: classify(e.node.title) });
    }
    pages++;
    after = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor ?? null : null;
  } while (after && pages < 4);
  return {
    source: 'teamwork-graph',
    note: items.length
      ? 'Linked work items from Teamwork Graph, filtered to what you can see.'
      : 'Teamwork Graph returned no linked work items visible to you. An empty or permission-filtered result does not prove there is no prior decision.',
    items,
    pages,
  };
}

async function viaJiraLinks(issueId: string): Promise<LinkedContext> {
  const issue = await getIssue(issueId);
  const items: LinkedItem[] = (issue.fields.issuelinks ?? []).map((l) => {
    const other = l.outwardIssue ?? l.inwardIssue;
    const title = other?.fields?.summary ?? other?.key ?? 'Linked work item';
    return { title, issueKey: other?.key, role: classify(title) };
  });
  return { source: 'jira-links', note: 'Teamwork Graph was unavailable, so eezo used permitted Jira links instead.', items, pages: 1 };
}

export async function linkedContext(cloudId: string | undefined, issueId: string): Promise<LinkedContext> {
  if (cloudId) {
    try {
      return await viaGraph(cloudId, issueId);
    } catch (e) {
      console.warn('Teamwork Graph lookup failed; falling back to Jira links', String(e));
    }
  }
  return viaJiraLinks(issueId);
}
