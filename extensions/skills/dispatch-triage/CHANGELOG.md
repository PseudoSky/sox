## 1.8.0

### Minor Changes

- 1c594d3: The delivery lifecycle replaces the single blind review before the merge to `main` with a pre-PR review. Before any pull request opens, the plan's whole diff gets one static review against its spec and acceptance criteria, by `review` or `code-reviewer`. Corrections are verified against their own gates and are never reviewed again. Stop verbs are now host-granted: on Claude Code the dispatcher holds `TaskStop`, `Monitor` and `ListAgents`, and `send_message` is declared for messaging running agents.

## 1.7.0

- Close-the-loop and flow diagram follow the delivery lifecycle; a fix to a finding is never blind-reviewed. Matches dispatcher 2.0.0.

## 1.6.1

- Finish the leaf→bucket terminology migration (764e8f71): the dispatch work unit is a **Bucket**; no `leaf` remains in the body.

# Changelog

## 1.6.0

- **A report/deferral claim is the `needs-triage` path.** Step 1 states it explicitly: a reported issue is routed through `definition-of-ready`'s `needs-triage` path before any dispatch, never assumed to be already understood.

## 1.5.0

- **Merge-first fix loop.** The flow block's two `dispatch-direct → review → merge` chains become `→ gates → merge → resolve → post-merge review`; the description and Step 7 now say the fix merges on its own gates and is `resolve`d on merge, with the review running from `main` afterwards and a HIGH bucketed as follow-up impl rather than stalling delivery.

## 1.4.1

- **Executor names corrected to the real registry (BUG-DISPATCH-PHANTOM-ROSTER).** `debugger` → `debug` and `architect-reviewer` → `architect` throughout the body, description, and README. Both were absent from the registry, so the playbook routed triage to agents that could not be resolved.

## 1.4.0

- Initial release. Ingested verbatim from `claude-agents` (`categories/dispatch/skills/dispatch-triage/SKILL.md`,
  v1.4.0, commit `6ffe0db1`) as part of the `dispatcher` v1.4.0 ingestion.
