# Openza repeating tasks v1

Health advertises `capabilities.repeats` as `{"protocolVersion":1}`. No schema
migration is needed: the repeat is the existing `recurrenceRule` text, written
by the desktop as `openza-repeat/1;FREQ=…` (see `public/repeat-rule.js`, which
matches the desktop's `RepeatRule` and its tests). Text without that prefix
belongs to Todoist, Microsoft To Do or an older version and is never read.

## Finishing

`task.complete` accepts an optional `payload.completedOn`, the local calendar day
(`YYYY-MM-DD`) it was finished. When it is present and the task is an Openza
repeat with no connected-app source, the same D1 batch also creates:

- the next round, with the next Date (and Deadline at the same distance), the
  same title, notes, status, priority, project, parent, duration and labels,
  and the rule with one fewer round when it is counted;
- an unticked copy of every live subtask, at every level, without dates.

The change is a `workspace.changed` with full records of the finished round and
everything created. Without `completedOn` the completion is unchanged and emits
`task.completed`; the desktop makes its own next round.

IDs match the desktop: the next round is `task_` plus the first 32 hex digits of
SHA-256 of `openza-repeat-next/<round id>/<attempt>`, attempts 0 to 7, and each
subtask copy uses its source subtask's ID the same way. An ID that is live means
the round was already made elsewhere, so nothing is created; a deleted ID is
skipped. A round finished on the Web and on a computer therefore names one next
round, and the desktop settles its refused copy quietly.

One completion may write at most 200 tasks and label links. Owner pages send the
count they reserved in `x-openza-fanout-bound`; more than that is refused with
`fanout_bound_exceeded` and nothing is written.

## Reopening

`task.reopen` accepts an optional `payload.takeBackNextRound: true`. The next
round and its subtask copies are removed in the same batch only while every one
of them is open and unchanged since it was made (entity version 1) and the
copies match the round's subtasks in number. Otherwise they stay and only the
round reopens. Removed rounds get non-restorable tombstones, so they are not
offered in Recently deleted. Take-back also needs the next round to carry the
round's title, parent and Space and the rule one step on, and every copy to have
a derived ID. Owner pages reserve the take-back in `x-openza-fanout-bound`; with
too little reserved, the round reopens and the next round stays.

Known gap: compaction joins tombstones to a `task.deleted` or purged change of
the same entity, so taken-back rows stay in D1 (hidden everywhere) until a later
compaction rule covers them.

A next round never goes into an archived or deleted project; it is created
without one. A round in an archived Space cannot be finished from the Web.
