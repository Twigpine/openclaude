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
      getComment: (params: Comment) => Promise<{ data: { body: string } }>
      deleteComment: (params: Comment) => Promise<unknown>
      createComment: (params: Issue & { body: string }) => Promise<unknown>
      listComments: (params: Issue) => Promise<unknown>
    }
  }
  paginate: (
    method: GitHub['rest']['issues']['listComments'],
    params: Issue & { per_page: number },
  ) => Promise<{ user: { login: string } | null; body?: string }[]>
}

async function postDeletionNotice(
  github: GitHub,
  issue: Issue,
  commentId: number,
): Promise<void> {
  const { issues } = github.rest
  const marker = `<!-- openclaude:deleted-comment:${commentId} -->`
  const body = [
    'A comment was automatically deleted because it contained a command that may download and run code. This automated check can make mistakes.',
    marker,
  ].join('\n\n')

  const maxAttempts = 3
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // GitHub may have accepted the POST before the response was lost.
      if (attempt > 1) {
        const comments = await github.paginate(issues.listComments, {
          ...issue,
          per_page: 100,
        })
        const posted = comments.some(
          item =>
            item.user?.login === 'github-actions[bot]' && item.body?.endsWith(marker),
        )
        if (posted) return
      }
      await issues.createComment({ ...issue, body })
      return
    } catch (error) {
      const { status = 0, response } = (error ?? {}) as {
        status?: number
        response?: { headers?: Record<string, string> }
      }
      // Octokit reports transport failures as 500. Leave permanent API errors alone.
      const retryAfter = Number(response?.headers?.['retry-after'] ?? 0)
      const transient = status === 408 || (status >= 500 && status < 600)
      const throttled = (status === 429 || status === 403) && retryAfter > 0
      if (attempt === maxAttempts || (!transient && !throttled)) throw error
      const seconds = Math.max(2 ** (attempt - 1), retryAfter)
      if (!Number.isFinite(seconds) || seconds > 60) throw error
      await new Promise(resolve => setTimeout(resolve, seconds * 1000))
    }
  }
}

export async function moderateIssueComment(
  github: GitHub,
  context: Context,
): Promise<void> {
  const { issue, comment } = context.payload
  if (!hasDownloadAndExecuteCommand(comment.body)) return

  const { issues } = github.rest
  const target = { ...context.repo, comment_id: comment.id }
  try {
    // A later edit gets its own run. Leave the new text alone.
    const current = await issues.getComment(target)
    if (current.data.body !== comment.body) return
    await issues.deleteComment(target)
  } catch (error) {
    // A maintainer or an earlier run may already have removed the comment.
    if ((error as { status?: number })?.status === 404) return
    throw error
  }

  const thread = { ...context.repo, issue_number: issue.number }
  await postDeletionNotice(github, thread, comment.id)
}
