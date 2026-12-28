import { hasDownloadAndExecuteCommand } from './pr-intent-scan.ts'

type Repo = { owner: string; repo: string }
type Issue = Repo & { issue_number: number }
type Comment = Repo & { comment_id: number }
type Context = {
  repo: Repo
  payload: {
    issue: { number: number }
    comment: { id: number; body: string }
  }
}

// The workflow supplies an authenticated Octokit client via actions/github-script.
type GitHub = {
  rest: {
    issues: {
      listComments: (params: Issue) => Promise<unknown>
      getComment: (params: Comment) => Promise<{
        data: {
          body: string
          node_id: string
          html_url: string
          minimized?: { reason: string | null } | null
        }
      }>
      deleteComment: (params: Comment) => Promise<unknown>
      createComment: (params: Issue & { body: string }) => Promise<unknown>
      updateComment: (params: Comment & { body: string }) => Promise<unknown>
    }
  }
  paginate: (
    method: GitHub['rest']['issues']['listComments'],
    params: Issue & { per_page: number },
  ) => Promise<{ id: number; user: { login: string } | null; body?: string }[]>
  graphql: (query: string, variables: { id: string }) => Promise<{
    minimizeComment: { minimizedComment: { isMinimized: boolean } }
  }>
}

export async function moderateIssueComment(
  github: GitHub,
  context: Context,
  mode?: string,
): Promise<void> {
  const { issue, comment } = context.payload
  if (!hasDownloadAndExecuteCommand(comment.body)) return

  const { issues } = github.rest
  const thread = { ...context.repo, issue_number: issue.number }
  const target = { ...context.repo, comment_id: comment.id }
  const marker = `<!-- openclaude:issue-comment:${comment.id} -->`
  const comments = await github.paginate(issues.listComments, {
    ...thread,
    per_page: 100,
  })
  const notice = comments.find(
    item =>
      item.user?.login === 'github-actions[bot]' && item.body?.endsWith(marker),
  )

  // An edit can arrive while a run is queued or paging through a long thread.
  // Only act on the exact text that triggered this run.
  const current = await issues.getComment(target).catch(error => {
    if (error.status !== 404) throw error
    return null
  })
  if (!current || current.data.body !== comment.body) return

  const link = `[This comment](${current.data.html_url})`
  let message: string
  if (mode === 'delete') {
    await issues.deleteComment(target)
    message =
      'A comment was automatically deleted because it contained a command that may download and run code.'
  } else if (mode === 'hide') {
    // Preserve an existing moderation decision and its reason.
    if (current.data.minimized) return
    const result = await github.graphql(
      `mutation HideIssueComment($id: ID!) {
        minimizeComment(input: { subjectId: $id, classifier: SPAM }) {
          minimizedComment { isMinimized }
        }
      }`,
      { id: current.data.node_id },
    )
    if (!result.minimizeComment.minimizedComment.isMinimized) {
      throw new Error('GitHub did not minimize the issue comment')
    }
    message = `${link} was automatically hidden for maintainer review because it contained a command that may download and run code.`
  } else {
    message = `${link} contains a command that may download and run code. Only run commands you understand and trust.`
  }

  const body = `${message}\n\nThis automated check can make mistakes.\n\n${marker}`
  if (!notice) {
    await issues.createComment({ ...thread, body })
  } else if (notice.body !== body) {
    await issues.updateComment({ ...context.repo, comment_id: notice.id, body })
  }
}
