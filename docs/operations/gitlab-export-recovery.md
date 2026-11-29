# Recover an unresolved GitLab export

Open the GitLab export dialog and select **Recover previous export**. BranchForge verifies the saved batch using a commit receipt or a unique commit marker. If verification is still in progress, select **Recover previous export** again to continue from the last verified point. A change to the branch head or receipt restarts the search. If the attempt remains unresolved, inspect it using the steps below.

## Inspect the attempt

Run these commands from the repository root with the intended BranchForge database configured as `DATABASE_URL`. The commands require database operator access.

```sh
pnpm --filter @branchforge/backend exec tsx scripts/gitlab-export-recovery.ts inspect PROJECT_UUID
```

Inspection shows the repository, branch, receipt, commit marker, temporary guard tag if present in the attempt, affected paths, and current legacy markers. It omits exported file bodies and prints a fingerprint of the inspected state.

## Clear a confirmed unapplied attempt

Use this procedure only with authoritative evidence that the original write never took effect and cannot still be applied. For example, GitLab can confirm a terminal rejection, or deployment logs can prove the request was never submitted. A timeout, missing commit marker, or unchanged branch does not establish that the request ended.

1. Quiesce all BranchForge instances or workers that could still send the request and keep them quiesced until the operation completes. Quiescing BranchForge alone does not establish that GitLab finished any request it already received.
2. Verify the outcome using the target repositories and branches in the inspection output. Confirm that your evidence covers every displayed attempt and legacy marker. For a guarded attempt, also verify that the temporary tag is absent or remove the matching saved tag after all requests have drained. Record the evidence in an incident ticket.
3. Inspect again. Use the latest fingerprint and the evidence reference below.

```sh
pnpm --filter @branchforge/backend exec tsx scripts/gitlab-export-recovery.ts \
  confirm-unapplied PROJECT_UUID FINGERPRINT \
  --write-confirmed-unapplied-and-drained INCIDENT_REFERENCE
```

The command stops if the inspected state changed or contains a commit receipt. It clears only unresolved-attempt data, including legacy attempt markers when present. Local content, pending file operations, tombstones and remote baselines are preserved. Retain the command output with the evidence.

## Preserve work when the outcome cannot be proved

Retain the unresolved state. Export a ZIP of the current BranchForge project and record its pending file operations. Inspect the current GitLab branch separately. For a legacy attempt that applied or for an outcome you cannot verify, use the two copies and the pending-operation list to reconcile changes in a separate project or recovery branch. Keep the original project and GitLab branch until the recovered project has been checked. Legacy rows predate the full batch snapshot and cannot establish which local versions GitLab received.

## Exact export review and new branches

Opening or refreshing the export dialog reads a local repeatable-read snapshot and an immutable GitLab revision. It does not promote defaults, repair source declarations, change pending operations or export history, reconcile attempts, or create branches. The review includes generated-file cleanup and source rewrites. Confirmation requires the content-bound review token and recomputes that plan before any writes. A stale review must be refreshed and explicitly confirmed again. Unrelated branch-head movement is permitted when all consulted file dependencies remain unchanged.

An unresolved attempt prevents a new review. Use **Recover previous export** in the dialog to verify and finalize the saved attempt, then review the current changes. This action verifies an accepted commit or cancels an unpublished attempt by removing its guard conditionally. If verification remains uncertain, preserve the attempt and use the operator procedure above; do not clear it solely because the branch looks unchanged.

Review releases its database snapshot before reading GitLab. Confirmation rechecks local inputs while holding project and source-file locks. Managed character, variable, and stat writes share the project lock. Recovery and attempt admission commit together, and later edits remain pending. A no-op confirmation rereads the reviewed remote dependencies before acquiring local admission locks and advancing baselines.

The review binds the declarations that affect generated output, including declarations in tracked Ren'Py files outside the push list. BranchForge compares those declarations at the chosen GitLab revision with the source ownership used for the export. Unrelated lines in those files do not invalidate the review. If the ownership declarations differ, pull the latest source and review again.

A reviewed export fetches the single validated revision into a temporary Git repository and constructs one commit with that parent, preserving the rest of the tree. The backend needs temporary disk space for the fetched revision. Before publication BranchForge creates a temporary tag with a random name through the linked GitLab project ID. Git atomically consumes that tag and publishes the commit using explicit expected values for both refs. A different repository without the matching guard cannot accept that push even if it has the same branch tip. On an existing branch the commit is a fast-forward child of the expected tip. On a new branch the ref must still be absent, so branch creation and publication occur together. If an existing branch advances and the push is definitely rejected, BranchForge rechecks the reviewed file revisions and declarations at the new tip before one retry. Relevant changes or another ref rejection require a fresh review. A lost or inconclusive response retains the attempt and its guard for recovery. BranchForge verifies an accepted result through the original numeric project ID before advancing local baselines.

Reviewed exports require Git 2.37 or newer on the backend and credentials with API access and Git-over-HTTPS push access to the target branch. The project must allow creation and deletion of temporary tags with the `branchforge-export-guard-` prefix. Projects with tag-triggered CI can exclude that prefix. The production image includes Git. Existing REST export attempts may still have left a newly created branch at its base or have a commit receipt from a different parent. Recovery verifies their saved path evidence and keeps inconclusive attempts for inspection.
