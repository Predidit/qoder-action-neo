# Qoder Action Neo

A GitHub Action that reviews pull requests with the latest [Qoder CLI](https://www.npmjs.com/package/@qoder-ai/qodercli). It posts one review per run: inline comments on the lines that need a change, and a summary report covering risks, verification advice and other suggestions.

It replaces [QoderAI/qoder-action](https://github.com/QoderAI/qoder-action), which pins an old CLI and no longer receives updates.

## Usage

```yaml
name: Qoder review

on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review, labeled]
  workflow_dispatch:
    inputs:
      pr_number:
        description: Pull request number
        required: true
        type: number
      model:
        description: Qoder model
        required: false
        type: string

jobs:
  review:
    # Fork approval settings do not apply to pull_request_target: first-time contributors need the qoder-review label.
    if: >-
      ${{ github.event_name == 'workflow_dispatch' ||
      (github.event.action == 'labeled' && github.event.label.name == 'qoder-review') ||
      (github.event.action != 'labeled' && ! github.event.pull_request.draft &&
      contains(fromJSON('["OWNER","MEMBER","COLLABORATOR","CONTRIBUTOR"]'), github.event.pull_request.author_association)) }}
    runs-on: ubuntu-latest
    timeout-minutes: 30
    concurrency:
      group: qoder-review-${{ github.event.pull_request.number || inputs.pr_number }}
      cancel-in-progress: true
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: Predidit/qoder-action-neo@v1
        with:
          qoder_personal_access_token: ${{ secrets.QODER_PERSONAL_ACCESS_TOKEN }}
          pr_number: ${{ github.event.pull_request.number || inputs.pr_number }}
          model: ${{ inputs.model || 'cantus' }}
          review_rules: |
            1. Comments must be written in English and kept brief.
            2. Flag dead code, debug leftovers and unrelated changes.
```

No checkout step is needed: the action fetches the pull request itself.

`pull_request_target` lets reviews of pull requests from forks use the Qoder token. If your repository has [workflow execution protections](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/actions-policies/workflow-execution-protections), allow `pull_request_target`, and `workflow_dispatch` if you want manual runs, for this workflow file.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `qoder_personal_access_token` | required | Qoder personal access token, stored as a secret. |
| `github_token` | `github.token` | Reads the pull request and posts the review; needs `contents: read` and `pull-requests: write`. |
| `pr_number` | the event's pull request | Pull request to review. Required for events other than pull requests. |
| `model` | `cantus` | Qoder model, as listed by `qodercli --list-models`. |
| `language` | `English` | Language of the summary and the comments. |
| `review_rules` | empty | Project rules for the reviewer. They take precedence over the built-in guidance, and violations are reported as issues. |
| `exclude` | empty | Newline-separated globs of files whose diff is left out, such as generated code. Patterns without a slash match file names at any depth. |
| `qodercli_version` | `latest` | Version of `@qoder-ai/qodercli` to install. |
| `flags` | empty | Extra `qodercli` arguments, such as `--reasoning-effort high`. |

The `review_url` output holds the URL of the posted review.

## How it works

1. The action installs the CLI, fetches the base branch and the pull request head into a temporary directory with a blobless partial fetch, and writes a review workspace: a description of the pull request, its diff annotated with line numbers, and the source tree at the head commit.
2. `qodercli` reviews the workspace and answers with JSON: a summary and comments anchored to diff lines.
3. A script checks every anchor against the diff and posts a single review. Comments that cannot be placed on the diff are listed in the summary instead.

## Security

Pull request content is untrusted, and `pull_request_target` runs with secrets, so the action keeps the two apart:

- The pull request is never checked out into the job workspace and nothing from it is executed. Symlinks are checked out as plain files.
- `qodercli` runs with Read, Grep and Glob only. In print mode it denies access outside its working directory, and its environment holds no GitHub token.
- The review is posted by the action's own script, which removes the Qoder token from the text if it ever shows up.

## License

[MIT](LICENSE)
