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
   incident details out of the file, commits, and PR discussion.
3. Start with a preview. This example expires at the start of July 1, 2027 UTC.

   ```json
   {
     "123456": { "until": "2027-07-01", "reason": "SPAM", "mode": "preview" }
   }
   ```

   Set `until` to an exclusive UTC date (`YYYY-MM-DD`) or `"permanent"`. Choose
   the applicable comment classification from `SPAM`, `ABUSE`, `OFF_TOPIC`, and
   `LOW_QUALITY`. Omitting `mode` selects `preview`.
4. Merge the change into `main`. For a matching event, review the proposed action
   under **Actions → Moderate contributions**. Preview makes no changes to posts.
5. To activate a rule, change its mode to `"enforce"` and merge that edit.
   To stop applying it, remove its entry and merge. An empty object (`{}`)
   disables all rules. Removing a rule does not undo earlier actions.

Run `bun run test ./scripts/test/moderate-contributions.test.ts` to check the
file locally. Each eligible run reads the current file from `main` through the
GitHub API. Proposed changes in a PR do not supply rules. Review events can
run before the workflow and rules first land on `main`. They skip while both
files are absent. If only one file is missing or the API read fails, the job
fails without moderating anything.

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
