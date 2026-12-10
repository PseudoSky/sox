---
'@adhd/sox-extension-dispatcher': minor
'@adhd/sox-extension-dispatch-contract': minor
'@adhd/sox-extension-dispatch-direct': minor
'@adhd/sox-extension-dispatch-triage': minor
---

The delivery lifecycle replaces the single blind review before the merge to `main` with a pre-PR review. Before any pull request opens, the plan's whole diff gets one static review against its spec and acceptance criteria, by `review` or `code-reviewer`. Corrections are verified against their own gates and are never reviewed again. Stop verbs are now host-granted: on Claude Code the dispatcher holds `TaskStop`, `Monitor` and `ListAgents`, and `send_message` is declared for messaging running agents.
