# Moderating OpenClaude contributions

[Moderate contributions](../workflows/moderate-contributions.yml) applies decisions
made by maintainers under the [Code of Conduct](../../CODE_OF_CONDUCT.md) and
[contributor guidelines](../../CONTRIBUTING.md#contributor-conduct). It runs only in
`Twigpine/openclaude` and uses GitHub's automatic workflow token. You can manage
all rules by editing [rules.json](rules.json) through the normal pull request
process. No repository settings, Actions variables, or custom secrets are needed.

## Add, change, or remove a rule

1. Find the numeric GitHub account ID with `gh api users/USERNAME --jq .id`.
   Confirm the account before adding it. IDs survive username changes.
2. Edit [rules.json](rules.json) and keep existing entries for other accounts.
   The file and its Git history are **public**. Keep reporter identities and
   incident details out of the file, commits, and PR discussion. Confirm that
   any public explanation accurately describes the decision for that account.
3. Start with a preview. This example expires at the start of July 1, 2027 UTC.

   ```json
   {
     "123456": {
       "until": "2027-07-01",
       "reason": "SPAM",
       "closeReason": "RESOURCE_ABUSE",
       "mode": "preview"
     }
   }
   ```

   Set `until` to an exclusive UTC date (`YYYY-MM-DD`) or `"permanent"`.
   GitHub uses `reason` to minimize comments and reviews. Choose `SPAM`, `ABUSE`,
   `OFF_TOPIC`, or `LOW_QUALITY`. The optional `closeReason` selects a
   [public explanation](#public-closure-reasons) for issues and PRs. Omit it
   for silent closure. Omitting `mode` selects `preview`.
4. Merge the change into `main`. For a matching event, review the proposed action
   and any proposed notice under **Actions → Moderate contributions**.
   Preview makes no changes to posts.
5. To activate a rule, change its mode to `"enforce"` and merge that edit.
   To stop applying it, remove its entry and merge. An empty object (`{}`)
   disables all rules. Removing a rule does not undo earlier actions.

Run `bun run test ./scripts/test/moderate-contributions.test.ts` to check the
files locally. The workflow reads rules and explanations from `main` through
the GitHub API. A PR cannot supply its own rules or notice text. Before the
first installation, review events skip when all three moderation files are
absent. A partial installation or failed read stops the job before any writes.

## Public closure reasons

Choose the key that matches the existing moderation decision. The workflow
does not infer misconduct from a submission. Review the exact wording in
[close-reasons.json](close-reasons.json) before enabling a notice. Editing
a message changes future notices for every account using that key.

| `closeReason` | When to use it |
| --- | --- |
| `SPAM` | Repeated unsolicited ads, referral links, or sales pitches in project threads. |
| `ISSUE_AND_REVIEW_SPAM` | Bursts of issue reports, repetitive review comments, or repeated review requests that overwhelm triage. |
| `CONTRIBUTOR_GUIDELINES` | Repeatedly submitting changes outside agreed scope or resubmitting work maintainers declined. |
| `RESOURCE_ABUSE` | Repeated submissions without meaningful changes that consume build, test, or automated review capacity. |
| `RESOURCE_ABUSE_AND_ABANDONED_PRS` | Repeatedly consuming CI capacity and reviewer time on PRs left unfinished after feedback. |
| `DUPLICATE_SUBMISSIONS` | Repeatedly opening parallel issues or PRs for work already under discussion. |
| `ABANDONED_REVIEWS` | Repeatedly leaving requested revisions, test failures, or reviewer questions unanswered. |
| `IGNORED_REVIEW_FEEDBACK` | Repeatedly seeking approval without fixing or explaining outstanding findings. |
| `OFF_TOPIC` | Repeated use of project issues or PRs for unrelated topics. |
| `HARASSMENT` | Personal attacks, intimidation, or unwanted contact in project spaces. |

After closing an issue or PR, the workflow posts the selected explanation
with links to the contributor guidelines and Code of Conduct. The notice
mentions asking for a second look only where contact is allowed. Reopening
or rerunning the job does not repeat a notice that is still present. A failed
comment write leaves the item closed and fails the job. A maintainer can
reopen the item if the rule was applied in error.

## Coverage

- Closes issues as **not planned** and closes PRs when the listed author opens
  or reopens them. Another maintainer can reopen them.
- Minimizes new or edited conversation comments on issues and PRs, including
  fork PRs. Readers can expand them. Comments never close or lock the thread.
- Minimizes inline comments and nonempty review bodies on same-repository PRs.
  [Fork reviews normally have read-only tokens](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#how-permissions-are-calculated-for-a-workflow-job)
  and are skipped. Review votes are unaffected.
- Acts after posting. It does not scan old content, suppress notifications,
  or stop CodeRabbit or required CI checks. A GitHub organization block is
  still needed to prevent submissions outright.
