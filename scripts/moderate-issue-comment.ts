import { hasDownloadAndExecuteCommand } from './pr-intent-scan.ts'

type Repo = { owner: string; repo: string }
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
      createComment: (params: Repo & { issue_number: number; body: string }) => Promise<unknown>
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

  await issues.createComment({
    ...context.repo,
    issue_number: issue.number,
    body: 'A comment was automatically deleted because it contained a command that may download and run code. This automated check can make mistakes.',
  })
}
