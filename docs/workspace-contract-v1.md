# Additive workspace contract v1

Source-only Cloud/Desktop coordination contract. Protocol remains 1; task and
receipt data are not rewritten.
No deployment, live provider, installed-app, or production access is authorized.

## Provider-observed reopen

`task.providerObservedReopen` is a provider-state reconciliation mutation. It is accepted only by clouds advertising `capabilities.providerObservedReopen.protocolVersion: 1`. The desktop sends it only after a confirmed provider completion and a fresh provider read reports the linked task open. It opens the cloud task and clears `completed_at` only when the completion is strictly older than `observedAt`; a newer or equal completion remains completed. A real reopen advances the entity version/change sequence and publishes `task.reopened`. An already-open or stale observation changes neither task version nor feed, but returns a durable idempotent receipt. A retry with the same mutation ID returns the original receipt without another event. The mutation MUST NOT create an `external_commands` provider command; the provider already reopened the task. Schema 28 adds receipt-only storage for no-op observations. Deploy the Worker update before Desktop to enable reconciliation; Desktop is tolerant of an older Cloud, retains deferred observations, and sends them after a later capability check succeeds.

`task.providerObservedCompletion` (`{completedAt,observedAt}`) is the matching completion observation. It is accepted only by clouds advertising `capabilities.providerObservedCompletion.protocolVersion: 1`. Desktop sends it when a provider refresh reports a linked task as finally completed; finishing one occurrence of a repeating task is a date change and MUST NOT be sent. It completes a live, open cloud task unless a reopen is waiting for the provider, was accepted at or after `observedAt`, or was cancelled or rejected and is newer than the mutation's `baseEntityVersion` (the device has not heard of it yet). It publishes `workspace.changed` with the current task record, not `task.completed`, because Desktop turns `task.completed` into a provider command. It never creates or changes an `external_commands` row. An observation that changes nothing returns a durable receipt from the schema 28 no-op table.

`source.unlink` (`{integrationKind,externalIdHash,observedAt}`) needs `sourceUnlink:{protocolVersion:1}` and only `desktop_sync`: it asks the connected app for nothing, must name the stored source, and is refused with `command_busy` while any delivery for the task has started, even one whose request was replaced since. Desktop sends it after the user keeps a task whose provider item no longer exists. It keeps the task with its last source title, removes the source descriptor and owner, clears the catalog adoption, and cancels a waiting provider command with `missing_source`. It is refused with `command_busy` while a provider delivery has started, and changes nothing when the source differs or was refreshed after `observedAt`. Desktop keeps both operations until an updated cloud advertises them; neither needs a schema change.

`source.takeover` (`{integrationKind,externalIdHash}`) needs `sourceTakeover:{protocolVersion:1,candidatesPath:"/v1/provider/takeover-candidates"}` and `provider_bridge`. A computer sends it for a live task whose source it can see in its own connected app, after the task's recorded owner was revoked. It makes the sender the task's source owner, cancels a reservation of the old owner that can no longer start (the request stays waiting for the new owner), and releases the old owner's catalog record for that source in the same way as a device release, so the sender can publish its own. It changes nothing, with an ordinary receipt, when the source differs, the owner is not revoked, the task has no recorded owner, the sender cannot bridge providers, or a delivery or catalog request of the old owner has started or is uncertain. Revoking the owner is the owner's decision; no other confirmation is asked. `GET /v1/provider/takeover-candidates` (`provider_bridge`, optional `cursor`) lists `{taskId,integrationKind,externalIdHash}` for the tasks that the same rule lets the caller take over, 500 per page in task ID order with `nextCursor`, so a desktop sends `source.takeover` only for those whose source it can see. No schema change.

When a claim is refused with `command_superseded`, the error can carry `requestState` (`confirmed`, `rejected` or `cancelled`): how that exact request ended. The change feed does not report a cancellation, so a second device learns here that a reopen was dismissed and stops sending the provider's older completion. Desktop treats a missing value as unknown.

`externalCommand.cancel` is accepted only when `providerCommandCancellation:{protocolVersion:1}` is advertised. It cancels only the exact `requestedChangeSeq`; a superseded sequence is rejected and cannot affect a newer command. It creates no delivery claim or provider invocation, and a started delivery cannot be cancelled. The terminal `cancelled` state is included in bootstrap. Its change-feed notification uses the existing `workspace.changed` event with the current task record, not a new feed operation or a provider-command payload, so schema-26 Desktop readers remain compatible. Requests are idempotent by mutation ID.

`task.createHistoricalCompletion` is accepted only when `historicalCompletionImport:{protocolVersion:1}` is advertised. With `baseEntityVersion:null`, it creates a completed historical task from its completed timestamp; with a base entity version, it applies that historical completion to an already-created open task. Both forms emit the existing `workspace.changed` feed operation with the current task record and never create an `external_commands` row. Desktop uses the update form after `task.createRich` so rich task fields are preserved. Initial upload MUST use this operation for completed historical tasks rather than synthesizing a live `task.complete` command. `workspace.changed` is already supported by schema-26 desktops, so upgrading the Cloud first does not introduce a new feed operation.

Schema 27 adds terminal provider-command cancellation and historical completion import. Schema 28 stores no-op provider-reopen receipts without publishing a change. Update Cloud first through **Personal Cloud → Manage → Update**, which applies only outstanding migrations in numeric order (schema 26 applies 0027 then 0028; schema 27 applies 0028 only); verify health, then update Desktop. Schema-26 desktops receive only the already-supported workspace change shape. A newer Desktop that sees an older Cloud defers these operations until a later successful capability check.

## Negotiation and compatibility

`GET /health` returns the current schemaVersion and existing
`mutationBatch` capabilities and
`providerObservedReopen:{protocolVersion:1}`, `providerObservedCompletion:{protocolVersion:1}`,
`sourceUnlink:{protocolVersion:1}`, `sourceTakeover:{protocolVersion:1,candidatesPath}`, `providerCommandCancellation:{protocolVersion:1}`,
`historicalCompletionImport:{protocolVersion:1}`, and
`workspace:{protocolVersion:1,path:"/v1/tasks/mutations",schemaVersion:<current>}`,
`labelSpaces:{protocolVersion:1}`, `projectMove:{protocolVersion:1}`,
`taskTrash:{protocolVersion:1}` (schema 31), `checklistOrder:{protocolVersion:1}`
(schema 32), `bulkTaskEdits:{protocolVersion:1}` (the
extended `task.patch` below), and
`providerCatalog:{protocolVersion:2,path:"/v1/provider/catalog",intentsPath:"/v1/provider/intents"}`.
Desktop accepts supported old schemas17–28. Negotiate the optional bounded
`workspacePaging` capability using [Workspace paging v1](workspace-paging-v1.md).
Missing workspace capability
uses old operations and does not send new envelopes. Schema 23 changes are
additive but old Desktop cannot consume `workspace.changed`: Desktop must
negotiate `workspace=1` on `/sync/changes` and `/sync/bootstrap` to receive new
workspace changes/snapshot metadata. Old readers receive `upgrade_required`
(409) at the first new workspace change, before advancing past it; they must
not ACK/skip it. No automatic downgrade or lossy fallback after new operations.
Clients that support label scopes request `labelSpaces=1` with `workspace=1` on
bootstrap and change reads. Readers without label-scope support cannot
bootstrap a workspace with scoped labels or advance past a label metadata
change. Writers retain scoped label changes locally if the capability is absent.
Clients that support Recently deleted request `taskTrash=1` with `workspace=1`;
see [Recently deleted](#recently-deleted-tasktrash-capability-1).
Clients that support the shared checklist order request `checklistOrder=1` with
`workspace=1`; see [Checklist order](#checklist-order-checklistorder-capability-1).
Existing single mutations remain compatible; optional ordered batch stays max 2,
16 KiB, full prevalidation, contiguous durable-prefix receipts, not one transaction.

## Mutation envelope and atomicity

Every operation below uses the existing exact 11-key envelope at
`POST /v1/tasks/mutations`: protocolVersion, product, instanceId, deviceId,
mutationId, deviceSequence, operation, entityId, baseEntityVersion, payload,
clientCreatedAt. UTC timestamps are canonical `yyyy-MM-ddTHH:mm:ss.fffZ`.
IDs retain existing bounded identifier syntax; allocate globally distinct IDs.
`baseEntityVersion:null` creates; update/delete supplies current positive version.
Exactly persisted canonical envelopes, immutable hash/receipt, device sequence,
entity-version claims, change and counter are committed with domain writes in
one D1 batch. Duplicate replay returns original receipt; changed reused ID fails.
No stale reference resurrection, no overwrite of provider-owned titles, no
credentials, tokens, raw private provider settings, or provider API calls in Cloud.

Operations with owner session + CSRF or `desktop_sync`:

- `space.put`: `{space:{name,color,icon,sortOrder,isArchived,createdAt}}`.
- `label.put`: `{label:{name,spaceId,allowRemoval}}` with a null base version for a new or legacy unversioned label. A null space means All spaces. A scope change that would remove active task links requires `allowRemoval`.
  `createdAt` is immutable after creation; updatedAt server timestamp. All names
  trimmed/nonempty, UTF8 <=512. Last active Space cannot be archived.
- `project.put`: `{project:{spaceId,name,description,color,icon,parentId,sortOrder,status,isFavorite,createdAt}}`.
  Status `active|completed|archived`; description nullable <=4096 UTF8; Space must
  be active. Project Space/createdAt immutable; provider project ownership excluded.
- `project.delete`: `{}`; versioned permanent tombstone. Atomically sets projectId
  null and workflowStatus `inbox` on its live tasks, increments each task version.
- `task.createRich`: `{task:{id,spaceId,title,workflowStatus,priority,createdAt,notes,
  plannedOn,plannedAt,deadlineOn,deadlineAt,scheduledStart,recurrenceRule,projectId,
  scheduledEnd,durationMinutes,labels:[{id,name}]}}`; completion open, parent null. All fields required; nullable
  optional values explicit null. Priority 1–4; workflow existing five values.
  plannedOn/At and deadlineOn/At mutually exclusive. scheduledStart nullable exact
  UTC timestamp; recurrenceRule nullable <=512 UTF8. Existing active Space and unarchived project
  required, labels <=32. Creates task+fields+labels atomically, never partial create.
  Optional `source` alongside task uses existing SafeSourceDescriptor and requires
  authenticated `provider_bridge` device (not owner cookie); ownership recorded.
- `task.patch`: `{fields:{...}}`, nonempty subset of title, notes, workflowStatus,
  priority, plannedOn, plannedAt, deadlineOn, deadlineAt, scheduledStart, scheduledEnd, durationMinutes,
  recurrenceRule, projectId. Same value validation. Date alternatives clear their
  counterpart; provider title is immutable. Project must be unarchived in task Space; completed projects remain assignable like Linux Desktop.
  Bulk edits may add `labelIds`, `priorLabelBound` and `parentId` to the payload.
  When `labelIds` or `parentId` is present, `fields` may be empty. The whole
  patch is one version and one change, or nothing:
  - `labelIds`: at most 128 unique IDs, the complete replacement set. Each must
    exist, not be deleted, and be global or scoped to the task Space, otherwise
    `version_conflict`.
  - `priorLabelBound`: integer 0..128, required exactly when `labelIds` is
    present (else `invalid_request`). Desktop sends the task's label count before
    the edit. If the task has more links to live labels than this, the patch is
    `version_conflict`. Links to deleted labels are neither counted nor removed.
  - `parentId`: null to detach, or a live task in the same Space that is not the
    task itself or its descendant (`version_conflict`). Refused with
    `invalid_request` for a provider-linked task, whose parent is read only.
  Desktop sends these only when health reports
  `bulkTaskEdits:{protocolVersion:1}`; otherwise the edit waits in its queue.
  Dispatch cost is 25, plus 10 × (`labelIds.length` + `priorLabelBound`) when
  labels are present; a missing or invalid size is treated as over budget.
- `task.moveTree`: `{spaceId,fields:{...}}`; root detaches from outside parent;
  all live descendants move atomically, retain their internal parents, clear
  projects. Optional root fields same as patch (project assignment applies only
  to root and must match destination Space). Current descendant versions claimed
  inside the atomic transaction; no stale client enumeration / partial tree move.

New mutations append `operation:"workspace.changed",entityKind:"workspace"`,
entityId/envelope receipt version, payload
`{spaces:[],projects:[],tasks:[],scopes:[],catalog:[],intents:[],routes:[]}`; arrays contain
complete affected reference records and complete flattened task snapshots.
All seven arrays always present on new writes; immutable historical six-array changes decode scopes as empty. Task rich create includes complete task snapshot;
patch/tree/project-delete arrays carry complete snapshots of each affected task.
Concurrent uncommitted local changes are reconciled by entity version on Desktop. Consumers apply all arrays in one local transaction and
ACK only after durability. Reference records include id, entityVersion, updatedAt,
createdAt, deletedAt; Space includes name/color/icon/sortOrder/isArchived; Project
includes spaceId/name/description/color/icon/parentId/sortOrder/status/isFavorite.
Project parent must be live in the same Space; reject cycles. Deleting a project
detaches its immediate child projects atomically and increments their versions.
Task scheduledEnd nullable UTC and durationMinutes nullable integer 0–525600;
icon nullable UTF8<=128, color nullable UTF8<=64, sortOrder integer 0–2147483647.
Bootstrap workspace=1 adds metadata fields and scopes/catalog/intents/routes; task reads
expose exact deadlineAt, scheduledStart, local recurrenceRule and references.
Deleted reference rows are retained forever; old task assignment cannot rename,
unarchive or revive an existing reference. Archived Space/project task exclusion
matches Desktop; archived/completed Projects remain available in management UI.

## Recently deleted (taskTrash capability 1)

A task delete stays restorable for 30 days from its `deletedAt`, unless the task
is linked to a provider. `tombstones.restorable` records this, and
`tombstones.purgeAfter` is the end of the period. Send these operations only when
`taskTrash:{protocolVersion:1}` is advertised; otherwise keep them pending locally.
Both use the workspace envelope with the deleted task as `entityId`, the
tombstone version as `baseEntityVersion`, and an exact `{}` payload:

- `task.restore` makes the task live and removes its tombstone. The task follows
  its live parent when both were deleted together, else its live project, else its
  live parent, else its previous Space, else the default or first active Space. A
  project that is deleted or in another Space is cleared and workflowStatus becomes
  `inbox`. A live parent in another Space, or a parent that can never be restored
  (including one whose period has passed), is detached. Live descendants move to the task's Space, and labels outside that
  Space are removed.
- `task.purge` ends the restore period now. The tombstone stays with
  `restorable:false` and `purgeAfter` set to the purge time.

Each task is restored or purged on its own; a client restoring a subtree sends
parents first. A tombstone that is not restorable, or whose period has passed,
returns `invalid_transition`. When a restore and a purge race on one version, the
first wins and the other returns `version_conflict`.

Both append `workspace.changed` with the task as `entityId` and one extra payload
key, `taskTrash:"restored"` or `taskTrash:"purged"`. A restore carries complete
snapshots of the task and every moved descendant in `tasks`; a purge carries empty
arrays. A `/sync/changes` page that contains such a change returns
`upgrade_required` (409) unless the reader requested `taskTrash=1`, so an older
reader cannot advance past it.

With `taskTrash=1`, a restorable `task.deleted` change carries
`payload.restorable:true` (the key is absent otherwise), and every bootstrap
tombstone, paged or not, carries a boolean `restorable`. Without it both shapes are
unchanged. Bootstrap returns the complete record of a deleted task. Its `projectId`
and `parentId` may name a deleted record, because deleting a project clears it only
from live tasks.

### Compaction and purged content

`POST /sync/compact` removes a deleted task's row, labels and tombstone only when
`purgeAfter` has passed, every device that has sent changes has acknowledged the task's latest
deletion or purge change, no live task has it as a parent, and no provider delivery
is in progress. A revoked device is not waited for: it can never acknowledge again,
and its ID is never paired again. A purge therefore makes the content eligible at once instead of
after 30 days, but nothing is removed until compaction runs; it runs only on the
owner's request. Compaction never rewrites the change feed, so earlier changes can
still contain the task's previous content.

## Checklist order (checklistOrder capability 1)

`tasks.checklist_order` is a nullable integer: the shared manual position of a
checklist item (a task with a parent) among its siblings. Items sort by
`checklistOrder` ascending with null last, then `createdAt`, then `id`. Values need
not be dense or unique and may be negative.

Writers send it only when `checklistOrder:{protocolVersion:1}` is advertised:

- `task.createRich` accepts an optional `payload.task.checklistOrder`; absent
  stores null.
- `task.patch` accepts an optional `payload.fields.checklistOrder`; absent leaves
  the stored value unchanged, so older writers never erase it, and null clears it.
  It may be the only field. `task.moveTree` does not accept it.

The value is null or a JavaScript safe integer; any other type returns
`invalid_request`.

Desktops reject a task record with an unknown key, so a task record carries
`checklistOrder` only for readers that request `checklistOrder=1` (with
`workspace=1`) on `/sync/changes` and `/sync/bootstrap`, paged or not. For those
readers every task record, in `workspace.changed` payloads and in the snapshot,
ends with `checklistOrder` (null for records stored before schema 32). Other
readers receive exactly the previous task record keys. The owner's `GET /v1/tasks`
read includes `checklistOrder` on every task.

## Provider catalog and intent bridge

`GET /v1/provider/catalog` owner-authenticated read, no query; returns protocol,
product, instance, current server read timestamp, scopes/catalog/intents/routes arrays.
`GET /v1/provider/intents` requires `provider_bridge` Bearer; no query; returns
only authenticated device's pending/started/uncertain intents (max 100 ordered),
no history scans. UI must show pending Desktop and uncertainty, never claim
local/provider completion from accepted cloud intent alone.

`provider.catalog.put` requires provider_bridge; entityId is opaque catalog ID,
base null/new or positive/update; payload
`{item:{scopeId:string,source:<existing SafeSourceDescriptor>,isSkipped:boolean,available:boolean,
 adoptedTaskId:string|null,labelNames:string[],projectChoices:[{id,name}]}}`.
Labels <=32, project choices <=32, IDs opaque locally mapped provider IDs/hashes.
Cloud pins publishing device+integrationKind+externalIdHash on first publish;
other devices / changed source identities rejected. catalog item source metadata
and choices only; credentials/private settings never uploaded. adoptedTaskId
must refer to live source-owned task of this exact bridge and hashed identity.
Unavailable entries retained; a newer observation can restore availability.
source.refreshedAt must not move backwards; equal observations with changed
scopeId/source/available/labelNames/projectChoices facts are rejected. Workflow flags
isSkipped/adoptedTaskId may change at the same observedAt under their entity
version fence; a live adopted task mapping cannot be cleared/rebound. Source identity is globally unique across bridge ownership.
No resurrection through an old catalog envelope.

`provider.intent.request` owner+CSRF or desktop_sync, base null, opaque intent ID:
`{intent:{bridgeDeviceId,action,catalogId,spaceId,route}}`.
Actions `adopt|skip|restore|route.put|route.delete`.
Source actions require live available catalogId owned by bridge; adopt requires
active target spaceId and unadopted record; skip/restore requires unadopted record.
Their route is null. Routing uses catalogId:null, spaceId:null, and route
`{id,scopeId,label,spaceId,moveToProjectId}` where scopeId names one owned Todoist
connection and label is nullable (unlabeled) or freely typed. route.put requires
an available connection, active target Space, and nullable opaque project choice
from that connection. route.delete supplies the same shape and permits unavailable
connections and archived target Spaces for cleanup. Bridge must be currently paired with provider_bridge capability.
Only one unresolved intent per catalog source or route ID; no automatic duplicate
provider action. Catalog/confirmed route facts remain unchanged until resolution.

`provider.intent.start` requires owning provider_bridge, current version,
payload `{}`: pending_desktop -> started. Persist local intent identity before
performing action. Replays use same mutation ID. Restarted started intent must
reconcile local/provider state; never repeat uncertain side effects blindly.
`provider.intent.resolve` same owner/current version:
`{state:"confirmed"|"rejected"|"uncertain",adoptedTaskId:string|null,errorCode:null|"authentication_required"|"provider_rejected"|"unsupported"|"retry_exhausted"|"delivery_uncertain"}`.
Only started/uncertain may resolve; confirmed requires null error, rejected
requires safe error (not delivery_uncertain), uncertain requires delivery_uncertain.
Confirmed adopt must reference already synchronized live source-owned task with
matching source identity and target Space; write rich task first via bridge,
then resolve. Confirmed skip/restore changes catalog flag; confirmed routing
updates/tombstones bridge route. Terminal confirmed/rejected never reopen.
Uncertain may reconcile later to confirmed/rejected; state remains visible.
Bridge catalog republish cannot silently erase unresolved intent or uncertain
state. Web receipt confirms only durable request; completion shown only from
bridge result. Local provider credentials and external-ID mapping remain Desktop.

## Acceptance

Migrations fresh+upgrades; auth scopes/CSRF/actor and ownership rejection;
canonical lost-response replay; sequence/version concurrent conflicts; atomic
multi-field creation/tree move/reference delete rollback; tombstone/no-resurrection;
rich date/recurrence query behavior; catalog ownership, request/start/recovery and
resolution; actual local Desktop/Cloud fixture without real providers; both prior
Web test sets/initial status/batch semantics, browser operations; measured query
budget for new max2 batches; source-secret scan and dry manifest verification.

## Pinned wire records and examples

All `workspace.changed.payload.tasks` entries are **complete flattened task
snapshots**, not `{fields:...}` wrappers. Affected task rows (including all moved
descendants and project-delete tasks) carry every key below. Schema 25 includes a nullable task
`updatedAt` key containing its accepted server modification time. Desktop accepts
older snapshots without that key; explicit null means historical time is unknown.
Migration 25 backfills surviving change history, and keeps the value independently
of later compaction. Missing new values from legacy migrated rows are explicit null.
Source facts are kept in `source`; local recurrenceRule is separate and source
recurrence is never written by task.patch. Provider source title is immutable.
Desktop must keep provider recurrence in the descriptor, not overwrite a local
recurrence overlay when refreshing provider snapshots.

```json
{
 "id":"task_example","spaceId":"space_default","projectId":null,"parentId":null,
 "title":"Example","completionState":"open","workflowStatus":"inbox","priority":3,
 "plannedOn":null,"plannedAt":null,"deadlineOn":null,"deadlineAt":null,
 "scheduledStart":null,"scheduledEnd":null,"durationMinutes":null,"recurrenceRule":null,
 "notes":null,"completedAt":null,"createdAt":"2026-10-13T00:00:00.000Z",
 "updatedAt":"2026-10-13T00:00:00.000Z",
 "entityVersion":1,"deletedAt":null,"labels":[],"source":null,"sourceOwnerDeviceId":null
}
```

`source` when present is the complete existing SafeSourceDescriptor (including
integrationKind/externalIdHash/sourceUrl/title/description/projectName/priority,
plannedOn/plannedAt/deadlineOn/deadlineAt/recurrenceRule/refreshedAt).
`sourceOwnerDeviceId` is the publishing device identity. Labels exactly `{id,name}`.

Space record exact keys: id,name,color,icon,sortOrder,isArchived,createdAt,
updatedAt,deletedAt,entityVersion. Boolean values are JSON booleans, not integers.
Project record exact keys: id,spaceId,name,description,color,icon,parentId,sortOrder,
status,isFavorite,createdAt,updatedAt,deletedAt,entityVersion. status as above;
no redundant isArchived key; derive from status. color/icon nullable strings.

Catalog record exact keys: id,bridgeDeviceId,scopeId,source,isSkipped,available,
adoptedTaskId,labelNames,projectChoices,entityVersion,createdAt,updatedAt.
Intent record exact keys: id,bridgeDeviceId,action,catalogId,spaceId,route,state,
adoptedTaskId,errorCode,entityVersion,createdAt,updatedAt.
Route record exact keys: id,bridgeDeviceId,scopeId,label,spaceId,moveToProjectId,
entityVersion,createdAt,updatedAt,deletedAt. route in a new intent has only the five
mutation keys id,scopeId,label,spaceId,moveToProjectId; null for source actions.
All IDs/timestamps strings, versions positive integers, nullable fields explicit
null. catalog source descriptor complete; flags booleans; choices `{id,name}`.

Catalog GET exact wrapper keys: protocolVersion,product,instanceId,serverReadAt,
scopes,catalog,intents,routes. Its intents array contains the latest intent for each
source/route target (including pending/started/uncertain) rather than historical
intent log. Routes include tombstones; catalog includes missing/unavailable
records. Provider intents GET exact wrapper keys: protocolVersion,product,
instanceId,serverReadAt,intents. Each intent has the above full record shape;
only authenticated bridge's unresolved entries, oldest first, maximum 100.

`/sync/bootstrap?workspace=1` keeps the existing outer keys
protocolVersion,product,checkpoint,snapshot. snapshot exact keys are existing
spaces,projects,tasks,labels,taskLabels,tombstones,sourceDescriptors,externalCommands
plus scopes,catalog,intents,routes. Spaces/projects are enriched complete records above;
tasks are complete task records above. taskLabels/sourceDescriptors remain in
their existing shapes as compatibility mirrors; new consumers must not double
apply relationships or recreate cleared source fields from mirror arrays.
No instanceId/serverReadAt key is added to bootstrap's outer wrapper.

`/sync/changes?after=0&limit=50&workspace=1` retains existing outer page keys.
Workspace change exact outer keys protocolVersion,product,changeSeq,mutationId,
operation,entityKind,entityId,entityVersion,payload,serverAcceptedAt; operation
workspace.changed/entityKind workspace. Payload has exactly all seven arrays
spaces,projects,tasks,scopes,catalog,intents,routes, plus only the extra keys that a
negotiated capability defines (such as `taskTrash`); an empty array means no affected
records of that kind. Atomic task creation example has one complete tasks entry,
all other arrays empty. Reference edits affect their reference array; project
delete also includes changed child projects and task snapshots. Bootstrap and
changes are durable within Desktop transaction before checkpoint ACK.

Routing scope is explicit even when moveToProjectId is null: the selected opaque scopeId identifies one owning Todoist connection. Never broaden to Microsoft or every bridge connection. Only the owning Desktop resolves raw provider identity.

Task title projection: source-bearing task reads and complete workspace snapshots use the current source descriptor title. The original SQL tasks.title remains creation storage, never an editable provider title. Local overlay recurrenceRule is distinct from source.recurrenceRule.

## Pinned scoped routing amendment (providerCatalog capability 2)

This section supersedes earlier unscoped catalog/routing shapes. Core envelope
protocol1 and workspace capability1 remain. Desktop accepts providerCatalog
capability1 for old Cloud browse/adopt/skip/legacy envelopes and capability2 for
scoped publication/routing. Publish new keys only after negotiating capability2.
No new unscoped routing is allowed. Historical envelopes still parse sufficiently
for exact canonical receipt replay before the new scope requirement is checked.
Historical catalog/routes missing scopeId project null/read-only for routing;
historical workspace changes with six arrays decode scopes as empty. New seven
arrays require the capability2-aware record decoder before checkpoint ACK.

provider.scope.put authenticates provider_bridge, uses an opaque scope_ entityId
and null base for create/current version for update. Exact payload:
{scope:{name,integrationKind,available,labelNames,projectChoices}}.
name is trimmed/nonempty UTF8<=512; integrationKind is nonempty <=64 and
immutable after creation; available boolean; labelNames and projectChoices use
the existing safe formats/bounds (max32 each; names UTF8<=512). Bridge owner is
immutable. Scope can exist with zero tasks and advertises cached project choices.
Exact scope record keys: id,bridgeDeviceId,name,integrationKind,available,
labelNames,projectChoices,entityVersion,createdAt,updatedAt.

provider.catalog.put item and catalog records add scopeId, required nonnull on
new capability2 publications, nullable/absent only for legacy replay/read. Scope
must belong to publishing bridge and its integrationKind must match source.
Once assigned, catalog scopeId is immutable. Initial legacy association may add
scopeId at the same observation timestamp under the entity version fence; all
existing source/availability/choice observation facts must remain identical. Existing catalog choice fields
remain for capability1 reading and source browsing.

Route exact new keys: id,scopeId,label,spaceId,moveToProjectId. New requests require
nonnull scopeId, owned Todoist scope. route.put requires available scope, active
Space and nullable project choice from THAT scope.projectChoices. label is typed
nullable/trimmed/nonempty UTF8<=512; suggestions do not restrict valid labels.
route.delete permits known owned Todoist scope even when unavailable or its
target Space archived, so stale local rules can be removed. Unknown/foreign
scopes and non-Todoist routing are rejected. Legacy unscoped requests with no
existing receipt are rejected unsupported and never sent to a provider.

GET /v1/provider/catalog adds scopes array. workspace.changed adds scopes array
(all seven arrays always present on new writes); bootstrap workspace=1 adds
snapshot.scopes. Schema23 creates provider_scopes plus nullable catalog.scope_id
FK and index. Root preserves pre-amendment synthetic states and initializes a
fresh fixture before final scoped acceptance. No production migration happened.
