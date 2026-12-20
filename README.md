# eezo — release memory for clinical AI teams

Atlassian Forge app for Codegeist 2026 (Apps for Specialized Industries). eezo turns a past Jira rejection into a reusable validation check. Two synthetic pathology models both score 92% recall; only one repeats the weak-stain Scanner B failure a reviewer recorded in October.

All cases, figures, thresholds, people and decisions are fictional. eezo does not diagnose patients, validate a medical device, determine regulatory obligations or authorize release.

## What is built

| Part | Where |
|---|---|
| Decision engine (G1–G6, typed predicates, integer arithmetic, outcome order, fingerprints) | `src/engine/evaluate.ts`, `src/engine/types.ts` |
| Synthetic sample (cell-based, totals always reconcile) | `src/engine/sample.ts` |
| Jira issue panel — verdict, checks, evidence editor, comparison, follow-up, simulation, linked context, decision editor, sample setup | `src/frontend/panel.tsx` |
| Project settings page — rule register | `src/frontend/settings.tsx` |
| Resolver, storage (Forge KVS), Jira REST as the user | `src/index.ts`, `src/backend/*.ts` |
| Teamwork Graph `jiraWorkItemHierarchy` lookup, with a labelled Jira-links fallback | `src/backend/graph.ts` |
| Rovo agent + 3 read-only actions (`compare-releases`, `explain-decision`, `check-release`) | `manifest.yml`, `src/backend/rovo.ts` |
| 35 tests: every engine-checkable acceptance test in the plan, plus a mocked end-to-end loop | `test/` |

```
npm install
npm test          # vitest
npm run typecheck
```

## Deploy (needs your Atlassian account)

1. `forge login` (API token from id.atlassian.com).
2. `forge register` — replaces the placeholder `app.id` in `manifest.yml`.
3. `forge deploy -e development` then `forge install -e development` on your Jira dev site (add Confluence only if needed — it is not).
4. Verify on the site before claiming bonuses (see below), then `forge deploy -e production`, Developer Console → Distribution → **Sharing**, and paste the link into Devpost.

### Verify on a real site before recording

- **Teamwork Graph**: the panel's *Linked context* box shows a green "Teamwork Graph" lozenge when the live call works, and "Jira links fallback" otherwise. The scope `read:graph:issue:jira` and the ARI format `ari:cloud:jira:{cloudId}:issue/{issueId}` come from the docs/convention and have not been exercised yet. Claim the graph bonus only if the green lozenge appears.
- **Rovo**: ask the three conversation starters from a release work item; then ask it to ignore DEC-4 and confirm the outcome stays *Hold*.
- **UI Kit layout** in the issue panel width (tables are wide).

## Judge path

1. Open any work item in a project where you can create work items → eezo panel → **Load sample project**. Running it again reopens the same set; it never overwrites edits (reset needs typing `RESET`).
2. Open **A · v3.0** → *Evidence missing*: only separate Scanner B and weak-stain results exist. **Edit evidence** → supply 76/100 → the assessment is marked stale → **Recheck** → *Hold*.
3. **Compare versions** against B: identical overall and scanner rows; only Scanner B × weak stain differs. **Draft follow-up** → preview → create (reused if pressed again).
4. Open **B · v3.1** → *Ready for human review*. Open **C · v4.0** → *Scope review* regardless of the score.
5. Open **DEC-4** → the decision editor with plain-English preview, revision history and admin-only activation. Tighten the threshold → B becomes stale → Recheck → *Hold*.
