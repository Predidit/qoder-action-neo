## Follow-up review

An earlier review covered this pull request up to commit {{PREVIOUS_SHA}}, and the author has pushed changes since. Two more files describe that state:

- `context/previous-review.md`: the previous summary, and every inline comment thread started by earlier reviews with its key (such as `T1`), its state and the replies to it.
- `context/since-last-review.diff`: the changes since the previous review, in plain git diff format. It can include changes merged from the base branch.

In `context/diff.txt`, added lines that are new or changed since the previous review are marked `+*` instead of `+`.

Spend your effort on what changed since the previous review:

1. Check every open thread of the previous review against the current code in `head/`. A thread is fixed when the problem it describes no longer exists, whether the code it points at changed or the problem was solved elsewhere. A reply can explain why something is intended: accept a reasonable explanation and do not raise it again.
2. Review the new and changed code as carefully as in a first review, including whether the fixes bring new problems.
3. Do not repeat issues an earlier review raised: open threads stay visible to the author. Bring one up again only in the summary, briefly, when it is still important.
4. Anchor inline comments only to lines marked `+*`, with `"side": "RIGHT"`. Report problems elsewhere in the summary.

Add a `fixed` array to the JSON object with the keys of the open threads that are now fixed, for example `"fixed": ["T1", "T3"]`. These threads are resolved automatically, so list a thread only after confirming the fix in the code.
