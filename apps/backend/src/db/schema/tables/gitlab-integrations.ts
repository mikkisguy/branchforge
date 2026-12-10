/**
 * GitLab Integration Tables
 *
 * Stores user GitLab credentials (encrypted PAT), project-to-repository mappings,
 * and tracks sync operations for export/import functionality.
 */

import {
  pgTable,
  uuid,
  text,
  timestamp,
  integer,
  boolean,
  jsonb,
  index,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import {
  syncOperationEnum,
  syncStatusEnum,
  syncOperationStatusEnum,
} from "../enums.js";
import { users } from "./users.js";
import { projects } from "./projects.js";
import { projectFiles } from "./project-files.js";

/**
 * GitLab Integrations - User-level GitLab integration (stores encrypted PAT)
 */
export const gitlabIntegrations = pgTable(
  "gitlab_integrations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    encryptedToken: text("encrypted_token").notNull(),
    gitlabUrl: text("gitlab_url").default("https://gitlab.com"),
    username: text("username"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [unique("gitlab_integrations_user_id_unique").on(table.userId)]
);

/**
 * Project File Sync State - Track sync operations for individual files
 *
 * Prevents concurrent syncs, enables idempotent retry, provides audit trail.
 * References project_files table (which includes GitLab and zip sources).
 */
export const projectFileSyncState = pgTable(
  "project_file_sync_state",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectFileId: uuid("project_file_id")
      .notNull()
      .references(() => projectFiles.id, { onDelete: "cascade" }),
    contentHash: text("content_hash").notNull(), // SHA-256 for idempotency
    status: syncStatusEnum("status").notNull(), // 'synced', 'modified_local', 'conflict'
    startedAt: timestamp("started_at").defaultNow().notNull(),
    completedAt: timestamp("completed_at"),
    errorMessage: text("error_message"),
    rpyLabelCount: integer("rpy_label_count"),
    dbLabelCount: integer("db_label_count"),
  },
  (table) => [
    index("project_file_sync_state_project_file_id_idx").on(
      table.projectFileId
    ),
    index("project_file_sync_state_status_idx").on(table.status),
    // Prevent concurrent syncs: only one in-progress row per project file
    uniqueIndex("project_file_sync_state_in_progress_unique_idx")
      .on(table.projectFileId)
      .where(
        sql`${table.status} = 'MODIFIED_LOCAL' AND ${table.completedAt} IS NULL`
      ),
  ]
);

/**
 * GitLab repositories - Project to GitLab repository mapping
 */
export const gitlabRepositories = pgTable(
  "gitlab_repositories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    gitlabProjectId: integer("gitlab_project_id").notNull(),
    repositoryName: text("repository_name").notNull(),
    gitlabUrl: text("gitlab_url").default("https://gitlab.com"),
    defaultBranch: text("default_branch").default("main"),
    lastSyncedAt: timestamp("last_synced_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    unique("gitlab_repositories_project_id_unique").on(table.projectId),
    unique("gitlab_repositories_gitlab_project_id_unique").on(
      table.gitlabProjectId
    ),
  ]
);

/**
 * GitLab Sync Operations - Sync operations tracking
 */
export const gitlabSyncOperations = pgTable(
  "gitlab_sync_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    operation: syncOperationEnum("operation").notNull(),
    status: syncOperationStatusEnum("status").notNull(),
    branch: text("branch"),
    conflictCount: integer("conflict_count").default(0),
    // Actual GitLab commit id of the created commit (for exports)
    commitId: text("commit_id"),
    errorMessage: text("error_message"),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    completedAt: timestamp("completed_at"),
  },
  (table) => [
    index("gitlab_sync_operations_project_id_idx").on(table.projectId),
    index("gitlab_sync_operations_status_idx").on(table.status),
  ]
);

export interface GitlabExportAttemptSnapshot {
  version: 1;
  actions: Array<{
    action: "create" | "update" | "move" | "delete";
    filePath: string;
    previousPath?: string;
    content?: string;
    lastCommitId?: string;
  }>;
  before: Array<{ path: string; hash: string | null; lastCommitId?: string }>;
  guard?: { name: string; revision: string };
  declarations?: {
    keys: string[];
    files: Array<{ path: string; hash: string }>;
    // Absent on attempts saved before remote-only declaration discovery.
    excludedRemotePaths?: string[];
  };
  files: Array<{
    id: string;
    path: string;
    pushedHash: string;
    content: string;
    changedRemote: boolean;
    previousRemotePath: string | null;
    previousRemoteBranch: string | null;
    previousRemoteRevision: string | null;
    previousRemoteHash: string | null;
    previousPushedHash: string | null;
    pending?: {
      id: string;
      operation: "CREATE" | "RENAME" | "DELETE";
      remoteBasePath: string;
      localPath: string;
      updatedAt: string;
    };
  }>;
  labels: Array<{ id: string; fileId: string; hash: string }>;
  lines: Array<{ id: string; labelId: string; hash: string }>;
}

export interface GitlabExportVerificationProgress {
  head: string;
  next: string;
  receipt: string | null;
  match: { id: string; parent: string } | null;
}

/** One unresolved outbound GitLab batch per project. */
export const gitlabExportAttempts = pgTable(
  "gitlab_export_attempts",
  {
    projectId: uuid("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    operationId: uuid("operation_id")
      .notNull()
      .references(() => gitlabSyncOperations.id, { onDelete: "cascade" }),
    repositoryLinkId: uuid("repository_link_id").notNull(),
    gitlabProjectId: integer("gitlab_project_id").notNull(),
    gitlabOrigin: text("gitlab_origin").notNull(),
    branch: text("branch").notNull(),
    baseRevision: text("base_revision").notNull(),
    branchExisted: boolean("branch_existed").notNull(),
    message: text("message").notNull(),
    snapshot: jsonb("snapshot").$type<GitlabExportAttemptSnapshot>().notNull(),
    startedAt: timestamp("started_at").defaultNow().notNull(),
    dispatchedAt: timestamp("dispatched_at"),
    verification:
      jsonb("verification").$type<GitlabExportVerificationProgress>(),
    commitId: text("commit_id"),
  },
  (table) => [
    uniqueIndex("gitlab_export_attempts_operation_id_idx").on(
      table.operationId
    ),
  ]
);

// Types
export type GitlabIntegration = typeof gitlabIntegrations.$inferSelect;
export type NewGitlabIntegration = typeof gitlabIntegrations.$inferInsert;

export type GitlabRepository = typeof gitlabRepositories.$inferSelect;
export type NewGitlabRepository = typeof gitlabRepositories.$inferInsert;

export type GitlabSyncOperation = typeof gitlabSyncOperations.$inferSelect;
export type NewGitlabSyncOperation = typeof gitlabSyncOperations.$inferInsert;

export type ProjectFileSyncState = typeof projectFileSyncState.$inferSelect;
export type NewProjectFileSyncState = typeof projectFileSyncState.$inferInsert;
