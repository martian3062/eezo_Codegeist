import api, { route } from '@forge/api';

// Every Jira call runs as the requesting user, so Jira's own permissions apply.

export class JiraError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function json<T>(res: { ok: boolean; status: number; json: () => Promise<unknown>; text: () => Promise<string> }): Promise<T> {
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new JiraError(res.status, `Jira request failed (${res.status}) ${body.slice(0, 300)}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export interface JiraIssueLite {
  id: string;
  key: string;
  fields: { summary: string; project: { id: string; key: string }; issuelinks?: JiraLink[]; status?: { name: string } };
}

export interface JiraLink {
  id: string;
  type: { name: string; inward: string; outward: string };
  inwardIssue?: { id: string; key: string; fields?: { summary?: string } };
  outwardIssue?: { id: string; key: string; fields?: { summary?: string } };
}

export async function getIssue(idOrKey: string): Promise<JiraIssueLite> {
  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${idOrKey}?fields=summary,project,issuelinks,status`);
  return json<JiraIssueLite>(res);
}

/** True when the requesting user can open the issue. Never reveals why not. */
export async function canRead(idOrKey: string): Promise<boolean> {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/${idOrKey}?fields=summary`);
    return res.ok;
  } catch {
    return false;
  }
}

export async function hasProjectPermission(projectId: string, permission: string): Promise<boolean> {
  const res = await api.asUser().requestJira(route`/rest/api/3/mypermissions?projectId=${projectId}&permissions=${permission}`);
  const body = await json<{ permissions: Record<string, { havePermission: boolean }> }>(res);
  return Boolean(body.permissions?.[permission]?.havePermission);
}

export async function pickIssueTypeId(projectId: string): Promise<string> {
  const res = await api.asUser().requestJira(route`/rest/api/3/project/${projectId}`);
  const p = await json<{ issueTypes: { id: string; name: string; subtask: boolean; hierarchyLevel?: number }[] }>(res);
  const types = (p.issueTypes ?? []).filter((t) => !t.subtask && (t.hierarchyLevel ?? 0) === 0);
  const preferred = types.find((t) => t.name === 'Task') ?? types.find((t) => t.name !== 'Epic') ?? types[0];
  if (!preferred) throw new JiraError(400, 'This project has no standard issue type that eezo can use.');
  return preferred.id;
}

export function adf(paragraphs: string[]) {
  return {
    type: 'doc',
    version: 1,
    content: paragraphs.map((t) => ({ type: 'paragraph', content: t ? [{ type: 'text', text: t }] : [] })),
  };
}

export async function createIssue(projectId: string, issueTypeId: string, summary: string, paragraphs: string[], assigneeId?: string) {
  const fields: Record<string, unknown> = {
    project: { id: projectId },
    issuetype: { id: issueTypeId },
    summary,
    description: adf(paragraphs),
  };
  if (assigneeId) fields.assignee = { id: assigneeId };
  const doCreate = async (f: Record<string, unknown>) =>
    api.asUser().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ fields: f }),
    });
  let res = await doCreate(fields);
  if (!res.ok && assigneeId) {
    // assignment can fail on projects with restricted assignees — create unassigned rather than fail
    delete fields.assignee;
    res = await doCreate(fields);
  }
  return json<{ id: string; key: string }>(res);
}

let cachedLinkType: string | undefined;
export async function linkIssues(fromKey: string, toKey: string): Promise<void> {
  if (!cachedLinkType) {
    const res = await api.asUser().requestJira(route`/rest/api/3/issueLinkType`);
    const body = await json<{ issueLinkTypes: { name: string }[] }>(res);
    cachedLinkType = body.issueLinkTypes.find((t) => t.name === 'Relates')?.name ?? body.issueLinkTypes[0]?.name;
  }
  if (!cachedLinkType) return;
  const res = await api.asUser().requestJira(route`/rest/api/3/issueLink`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: { name: cachedLinkType }, inwardIssue: { key: fromKey }, outwardIssue: { key: toKey } }),
  });
  await json<void>(res);
}

export async function myself(): Promise<{ accountId: string; displayName: string }> {
  const res = await api.asUser().requestJira(route`/rest/api/3/myself`);
  return json(res);
}
