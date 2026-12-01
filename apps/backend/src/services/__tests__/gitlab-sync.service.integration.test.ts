/**
 * GitLab Sync Service Integration Tests
 *
 * Tests for the GitLab sync service against a real database.
 * Tests cover the new file-based architecture with projectFiles table.
 *
 * Prerequisites:
 * - DATABASE_URL_TEST environment variable must be set
 * - Test database must exist and have proper schema
 */

import {
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  beforeAll,
  vi,
} from "vitest";
import nock from "nock";
import { createHash } from "node:crypto";
import * as gitlabService from "../gitlab.service.js";
import * as gitlabRepoService from "../gitlab/gitlab-repository.service.js";
import * as gitlabExportAttemptService from "../gitlab/gitlab-export-attempt.service.js";
import * as logger from "../../lib/logger.js";
import * as gitlabFileService from "../gitlab/gitlab-file.service.js";
import * as gitlabApiClient from "../gitlab/gitlab-api.client.js";
import * as gitlabIntegrationService from "../gitlab/gitlab-integration.service.js";
import * as rpyParserService from "../rpy-parser.service.js";
import { getDb } from "../../db/index.js";
import {
  users,
  projects,
  labels as labelsTable,
  labelLines,
  characters,
  variables,
  stats,
  projectFiles,
  projectFilePendingOperations,
  projectSettings,
  gitlabSyncOperations,
  gitlabExportAttempts,
  gitlabRepositories,
} from "../../db/schema/index.js";
import { and, eq } from "drizzle-orm";
import {
  NotFoundError,
  ConflictError,
} from "../../middleware/error-handler.middleware.js";
import {
  detectConflicts,
  exportToGitlab,
  importFromGitlab,
} from "../gitlab-sync.service.js";
import { charactersService } from "../characters.service.js";
import type { ConflictResolution } from "../gitlab.types.js";
import { testEmail, testUuid } from "../../utils/test-ids.js";
import { calculateContentHash } from "../../lib/hash.js";
import * as labelsService from "../labels.service.js";
import { extractAndStripRpySymbols } from "../rpy-statements.service.js";
import { updateFileContent } from "../projects.service.js";
import {
  discardAllOperations,
  renameProjectFile,
  reverseOneOperation,
} from "../project-files-operations.service.js";
import { parseRPYFileWithLabels as parseRealRPY } from "../rpy/parser.js";
import {
  generateCharacterDefinitionsFile,
  generateStatsFile,
  generateVariablesFile,
  patchRPYWithVariables,
} from "../rpy-generator.service.js";
import { deleteVariable } from "../variables.service.js";
import { statsService } from "../stats.service.js";
import { getSyncOperation } from "../gitlab/gitlab-sync-ops.service.js";
import { GitLabEmptyImportError } from "../gitlab/gitlab-error.helpers.js";

import {
  generateExport,
  getExportForDownload,
  getExportPreview,
} from "../export.service.js";

/** Keep readable fixture names while supplying real per-file commit guards. */
function testCommitId(value: string): string {
  return /^[a-f0-9]{40}$/i.test(value)
    ? value
    : createHash("sha1").update(value).digest("hex");
}

describe("GitLabSyncService (Integration)", () => {
  let db: ReturnType<typeof getDb>;

  beforeAll(async () => {
    db = getDb();
  });

  // Test fixtures with hardcoded UUIDs
  const testUserId = testUuid("06000000", 1);
  const testProjectId = testUuid("16000000", 1);
  const testGitlabFileId = testUuid("56000000", 1);
  const testBranch = "main";

  // Factory helper for creating project file fixtures
  let projectFileFixtureCounter = 1;
  function createProjectFileFixture(
    overrides: {
      id?: string;
      filePath?: string;
      content?: string;
      contentHash?: string;
    } = {}
  ) {
    const id = overrides.id ?? testUuid("56000000", projectFileFixtureCounter);
    // Only increment counter for auto-generated IDs
    if (!overrides.id) {
      projectFileFixtureCounter++;
    }
    return {
      id,
      projectId: testProjectId,
      source: "GITLAB" as const,
      filePath:
        overrides.filePath ?? `game/script${projectFileFixtureCounter}.rpy`,
      fileType: "STORY" as const,
      content: overrides.content ?? 'label start:\n    "Content"\n    return',
      contentHash: overrides.contentHash ?? `hash${projectFileFixtureCounter}`,
    };
  }

  const testUser = {
    id: testUserId,
    email: testEmail("gitlab-sync-service", "owner"),
    passwordHash: "hashed_password",
    role: "OWNER" as const,
  };

  const testProject = {
    id: testProjectId,
    userId: testUserId,
    name: "Test Project",
    description: "A test project",
    maxStatDelta: 10,
    source: "GITLAB" as const,
  };

  const testGitlabFile = createProjectFileFixture({
    id: testGitlabFileId,
    filePath: "game/script.rpy",
    contentHash: "hash123",
  });

  const testScene = {
    id: testUuid("26000000", 1),
    projectId: testProjectId,
    title: "start",
    groupType: null,
    groupValue: null,
    labelNumber: 1,
    sequenceOrder: 0,
    route: "COMMON" as const,
    status: "DRAFT" as const,
    conditions: {},
    effects: {},
    projectFileId: testGitlabFileId,
    labelName: "start",
    labelPosition: 0,
  };

  const testCharacter = {
    id: testUuid("36000000", 1),
    projectId: testProjectId,
    name: "Sylvie",
    displayName: "Sylvie",
    renpyTag: "s",
    isLoveInterest: true,
    color: "#c8ffc8",
  };

  // Helper to clean up all test data
  async function cleanupTestData() {
    await db.delete(labelLines).where(eq(labelLines.labelId, testScene.id));
    await db.delete(labelsTable).where(eq(labelsTable.id, testScene.id));
    await db.delete(characters).where(eq(characters.id, testCharacter.id));
    await db
      .delete(projectFiles)
      .where(eq(projectFiles.projectId, testProjectId));
    await db
      .delete(gitlabSyncOperations)
      .where(eq(gitlabSyncOperations.projectId, testProjectId));
    await db.delete(projects).where(eq(projects.userId, testUserId));
    await db.delete(users).where(eq(users.id, testUserId));
  }

  // Helper to clean up additional test data (for multi-scene tests)
  async function _cleanupAdditionalData(labelIds: string[]) {
    for (const labelId of labelIds) {
      await db.delete(labelLines).where(eq(labelLines.labelId, labelId));
      await db.delete(labelsTable).where(eq(labelsTable.id, labelId));
    }
  }

  // Helper to set up test data
  async function setupTestData(includeGitlabFile = false) {
    // Insert user and project
    await db.insert(users).values(testUser);
    await db.insert(projects).values(testProject);
    if (includeGitlabFile) {
      await db.insert(projectFiles).values(testGitlabFile);
    }
  }

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.spyOn(gitlabRepoService, "listExportRpyFiles").mockResolvedValue([]);
    vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
      testCommitId("existing-sha")
    );
    nock.cleanAll();
    nock.disableNetConnect();
    projectFileFixtureCounter = 2; // Reset counter (1 is used by testGitlabFile)
    await cleanupTestData();
    await setupTestData(true); // Include gitlabFile by default
  });

  afterEach(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    await cleanupTestData();
  });

  describe("detectConflicts", () => {
    it("should detect no conflicts when local and remote are in sync", async () => {
      // Set up local scene with lines
      await db.insert(labelsTable).values(testScene);

      // Insert a line with the same content as remote
      await db.insert(labelLines).values({
        id: testUuid("46000000", 1),
        labelId: testScene.id,
        sequence: 1,
        contentType: "NARRATION" as const,
        content: "Same content",
        visualType: "GENERATED" as const,
      });

      // Mock GitLab API to return the same content (for getFileContent)
      vi.spyOn(gitlabRepoService, "getFileContent").mockResolvedValue(
        'label start:\n    "Same content"\n    return'
      );

      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [
          {
            label: "start",
            lineNumber: 1,
            dialogue: [{ speaker: null, text: "Same content", lineNumber: 2 }],
            choices: [],
            jumps: [],
          },
        ],
        characters: [],
        fileType: "STORY",
      });

      const result = await detectConflicts(
        testProjectId,
        testUserId,
        testBranch
      );

      expect(result).toMatchObject({
        hasConflicts: false,
        conflicts: [],
      });
    });

    it("should detect conflicts when local and remote content differs", async () => {
      // Set up local scene with lines
      await db.insert(labelsTable).values(testScene);

      // Insert a line with different content than remote
      await db.insert(labelLines).values({
        id: testUuid("46000000", 1),
        labelId: testScene.id,
        sequence: 1,
        contentType: "NARRATION" as const,
        content: "Local content",
        visualType: "GENERATED" as const,
      });

      // Mock GitLab API to return different content (for getFileContent)
      vi.spyOn(gitlabRepoService, "getFileContent").mockResolvedValue(
        'label start:\n    "Remote content"\n    return'
      );

      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [
          {
            label: "start",
            lineNumber: 1,
            dialogue: [
              { speaker: null, text: "Remote content", lineNumber: 2 },
            ],
            choices: [],
            jumps: [],
          },
        ],
        characters: [],
        fileType: "STORY",
      });

      const result = await detectConflicts(
        testProjectId,
        testUserId,
        testBranch
      );

      expect(result.hasConflicts).toBe(true);
      expect(result.conflicts).toHaveLength(1);
      expect(result.conflicts[0]).toMatchObject({
        label: "start",
        type: "dialogue_mismatch",
      });
    });

    it("should detect new remote labels", async () => {
      // First, clean up the default gitlab file to avoid extra conflicts
      await db
        .delete(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));

      // Create a gitlab file with a new label that doesn't exist locally
      const newGitlabFile = createProjectFileFixture({
        filePath: "game/chapter2.rpy",
        content: 'label chapter2:\n    "New chapter"\n    return',
      });
      await db.insert(projectFiles).values(newGitlabFile);

      // Mock GitLab API to return the new label content
      vi.spyOn(gitlabRepoService, "getFileContent").mockResolvedValue(
        'label chapter2:\n    "New chapter"\n    return'
      );

      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [
          {
            label: "chapter2",
            lineNumber: 1,
            dialogue: [{ speaker: null, text: "New chapter", lineNumber: 2 }],
            choices: [],
            jumps: [],
          },
        ],
        characters: [],
        fileType: "STORY",
      });

      const result = await detectConflicts(
        testProjectId,
        testUserId,
        testBranch
      );

      expect(result.hasConflicts).toBe(true);
      expect(result.conflicts).toHaveLength(1);
      expect(result.conflicts[0]).toMatchObject({
        label: "chapter2",
        type: "new_remote_label",
      });

      // Cleanup
      await db
        .delete(projectFiles)
        .where(eq(projectFiles.id, newGitlabFile.id));
      // Restore the default gitlab file
      await db.insert(projectFiles).values(testGitlabFile);
    });

    it("should detect deleted remote labels", async () => {
      // Set up local scene
      await db.insert(labelsTable).values(testScene);

      // Mock GitLab API to return empty content (file deleted or label removed)
      // We need to mock the getFileContent to return a file with different labels
      let callCount = 0;
      vi.spyOn(gitlabRepoService, "getFileContent").mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // First call for testGitlabFile - return different label
          return Promise.resolve(
            'label other:\n    "Other content"\n    return'
          );
        }
        return Promise.resolve("");
      });

      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [
          {
            label: "other",
            lineNumber: 1,
            dialogue: [{ speaker: null, text: "Other content", lineNumber: 2 }],
            choices: [],
            jumps: [],
          },
        ],
        characters: [],
        fileType: "STORY",
      });

      const result = await detectConflicts(
        testProjectId,
        testUserId,
        testBranch
      );

      expect(result.hasConflicts).toBe(true);
      // We expect 2 conflicts: "other" is a new remote label, and "start" was deleted remotely
      expect(result.conflicts.length).toBeGreaterThanOrEqual(1);

      // Check that we have the deleted_remote_label conflict
      const deletedConflict = result.conflicts.find(
        (c) => c.type === "deleted_remote_label"
      );
      expect(deletedConflict).toMatchObject({
        label: "start",
        type: "deleted_remote_label",
      });
    });

    it("should detect conflicts when dialogue with speakers differs", async () => {
      // Set up local scene with character
      await db.insert(labelsTable).values(testScene);
      await db.insert(characters).values(testCharacter);

      // Insert dialogue lines with speaker
      await db.insert(labelLines).values([
        {
          id: testUuid("46000000", 1),
          labelId: testScene.id,
          sequence: 1,
          contentType: "DIALOGUE" as const,
          content: "Local dialogue",
          speakerId: testCharacter.id,
          visualType: "GENERATED" as const,
        },
      ]);

      // Mock GitLab API to return different dialogue
      vi.spyOn(gitlabRepoService, "getFileContent").mockResolvedValue(
        'label start:\n    s "Remote dialogue"\n    return'
      );

      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [
          {
            label: "start",
            lineNumber: 1,
            dialogue: [
              { speaker: "s", text: "Remote dialogue", lineNumber: 2 },
            ],
            choices: [],
            jumps: [],
          },
        ],
        characters: [],
        fileType: "STORY",
      });

      const result = await detectConflicts(
        testProjectId,
        testUserId,
        testBranch
      );

      expect(result.hasConflicts).toBe(true);
      expect(result.conflicts).toHaveLength(1);
      expect(result.conflicts[0]).toMatchObject({
        label: "start",
        type: "dialogue_mismatch",
      });
    });

    it("should detect no conflicts when dialogue with speakers matches", async () => {
      // Set up local scene with character
      await db.insert(labelsTable).values(testScene);
      await db.insert(characters).values(testCharacter);

      // Insert dialogue lines with speaker matching remote
      await db.insert(labelLines).values([
        {
          id: testUuid("46000000", 1),
          labelId: testScene.id,
          sequence: 1,
          contentType: "DIALOGUE" as const,
          content: "Same dialogue",
          speakerId: testCharacter.id,
          visualType: "GENERATED" as const,
        },
      ]);

      // Mock GitLab API to return the same dialogue
      vi.spyOn(gitlabRepoService, "getFileContent").mockResolvedValue(
        'label start:\n    s "Same dialogue"\n    return'
      );

      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [
          {
            label: "start",
            lineNumber: 1,
            dialogue: [{ speaker: "s", text: "Same dialogue", lineNumber: 2 }],
            choices: [],
            jumps: [],
          },
        ],
        characters: [],
        fileType: "STORY",
      });

      const result = await detectConflicts(
        testProjectId,
        testUserId,
        testBranch
      );

      expect(result).toMatchObject({
        hasConflicts: false,
        conflicts: [],
      });
    });

    it("should handle multiple conflict types simultaneously", async () => {
      // Set up local scene with lines
      await db.insert(labelsTable).values(testScene);

      await db.insert(labelLines).values({
        id: testUuid("46000000", 1),
        labelId: testScene.id,
        sequence: 1,
        contentType: "NARRATION" as const,
        content: "Local content",
        visualType: "GENERATED" as const,
      });

      // Create another gitlab file for a new label
      const newGitlabFile = createProjectFileFixture({
        filePath: "game/chapter2.rpy",
        content: 'label chapter2:\n    "New remote"\n    return',
      });
      await db.insert(projectFiles).values(newGitlabFile);

      // Mock GitLab API to return different content based on file path (order-independent)
      vi.spyOn(gitlabRepoService, "getFileContent").mockImplementation(
        async (_projectId, _userId, filePath) => {
          if (filePath === "game/script.rpy") {
            return 'label start:\n    "Remote change"\n    return';
          } else if (filePath === "game/chapter2.rpy") {
            return 'label chapter2:\n    "New remote"\n    return';
          }
          return "";
        }
      );

      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockImplementation(
        (content) => {
          if (content.includes("Remote change")) {
            return {
              labels: [
                {
                  label: "start",
                  lineNumber: 1,
                  dialogue: [
                    { speaker: null, text: "Remote change", lineNumber: 2 },
                  ],
                  choices: [],
                  jumps: [],
                },
              ],
              characters: [],
              fileType: "STORY",
            };
          } else if (content.includes("New remote")) {
            return {
              labels: [
                {
                  label: "chapter2",
                  lineNumber: 1,
                  dialogue: [
                    { speaker: null, text: "New remote", lineNumber: 2 },
                  ],
                  choices: [],
                  jumps: [],
                },
              ],
              characters: [],
              fileType: "STORY",
            };
          }
          return { labels: [], characters: [], fileType: "STORY" };
        }
      );

      const result = await detectConflicts(
        testProjectId,
        testUserId,
        testBranch
      );

      expect(result.hasConflicts).toBe(true);
      expect(result.conflicts.length).toBeGreaterThanOrEqual(2);

      const conflictLabels = result.conflicts.map((c) => c.label);
      expect(conflictLabels).toContain("start");
      expect(conflictLabels).toContain("chapter2");

      const conflictTypes = result.conflicts.map((c) => c.type);
      expect(conflictTypes).toContain("dialogue_mismatch");
      expect(conflictTypes).toContain("new_remote_label");

      // Cleanup
      await db
        .delete(projectFiles)
        .where(eq(projectFiles.id, newGitlabFile.id));
    });

    it("should handle API errors gracefully", async () => {
      // Set up local scene
      await db.insert(labelsTable).values(testScene);

      // Mock GitLab API to throw error
      vi.spyOn(gitlabRepoService, "getFileContent").mockRejectedValue(
        new Error("API Error")
      );

      const result = await detectConflicts(
        testProjectId,
        testUserId,
        testBranch
      );

      expect(result).toMatchObject({
        hasConflicts: false,
        conflicts: [],
        error:
          "Conflict detection failed. Check your GitLab connection, branch name, and permissions, then try again.",
      });
    });

    it("should handle multiple scenes and lines correctly", async () => {
      // Create another gitlab file for the second scene
      const testGitlabFile2 = createProjectFileFixture({
        filePath: "game/chapter1.rpy",
        content: 'label chapter1:\n    "Chapter 1 Line 1"\n    return',
      });
      await db.insert(projectFiles).values(testGitlabFile2);

      // Set up two local scenes with multiple lines
      const testScene2 = {
        id: testUuid("26000000", 2),
        projectId: testProjectId,
        title: "chapter1",
        groupType: null,
        groupValue: null,
        labelNumber: 2,
        sequenceOrder: 1,
        route: "COMMON" as const,
        status: "DRAFT" as const,
        conditions: {},
        effects: {},
        projectFileId: testGitlabFile2.id, // Uses the dynamically generated ID
        labelName: "chapter1",
        labelPosition: 0,
      };

      await db.insert(labelsTable).values([testScene, testScene2]);

      await db.insert(labelLines).values([
        {
          id: testUuid("46000000", 1),
          labelId: testScene.id,
          sequence: 1,
          contentType: "NARRATION" as const,
          content: "Line 1",
          visualType: "GENERATED" as const,
        },
        {
          id: testUuid("46000000", 2),
          labelId: testScene.id,
          sequence: 2,
          contentType: "NARRATION" as const,
          content: "Line 2",
          visualType: "GENERATED" as const,
        },
        {
          id: testUuid("46000000", 3),
          labelId: testScene2.id,
          sequence: 1,
          contentType: "NARRATION" as const,
          content: "Chapter 1 Line 1",
          visualType: "GENERATED" as const,
        },
      ]);

      // Mock GitLab API to return matching content based on file path (order-independent)
      vi.spyOn(gitlabRepoService, "getFileContent").mockImplementation(
        async (_projectId, _userId, filePath) => {
          if (filePath === "game/script.rpy") {
            return 'label start:\n    "Line 1"\n    "Line 2"\n    return';
          } else if (filePath === "game/chapter1.rpy") {
            return 'label chapter1:\n    "Chapter 1 Line 1"\n    return';
          }
          return "";
        }
      );

      // Mock separate file parses for each scene based on content
      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockImplementation(
        (content) => {
          if (content.includes("Line 1") && content.includes("Line 2")) {
            return {
              labels: [
                {
                  label: "start",
                  lineNumber: 1,
                  dialogue: [
                    { speaker: null, text: "Line 1", lineNumber: 2 },
                    { speaker: null, text: "Line 2", lineNumber: 3 },
                  ],
                  choices: [],
                  jumps: [],
                },
              ],
              characters: [],
              fileType: "STORY",
            };
          } else if (content.includes("Chapter 1 Line 1")) {
            return {
              labels: [
                {
                  label: "chapter1",
                  lineNumber: 1,
                  dialogue: [
                    { speaker: null, text: "Chapter 1 Line 1", lineNumber: 2 },
                  ],
                  choices: [],
                  jumps: [],
                },
              ],
              characters: [],
              fileType: "STORY",
            };
          }
          return { labels: [], characters: [], fileType: "STORY" };
        }
      );

      const result = await detectConflicts(
        testProjectId,
        testUserId,
        testBranch
      );

      expect(result).toMatchObject({
        hasConflicts: false,
        conflicts: [],
      });

      // Cleanup
      await db.delete(labelLines).where(eq(labelLines.labelId, testScene2.id));
      await db.delete(labelsTable).where(eq(labelsTable.id, testScene2.id));
      await db
        .delete(projectFiles)
        .where(eq(projectFiles.id, testGitlabFile2.id));
    });
  });

  function mockRemoteFiles(
    read: (path: string) => string | null,
    revision: (path: string) => string = () => testCommitId("remote-rev-1")
  ) {
    return vi
      .spyOn(gitlabRepoService, "getFileContentWithMetadata")
      .mockImplementation(async (_projectId, _userId, path) => {
        const content = read(path);
        return {
          content,
          lastCommitId: content === null ? null : testCommitId(revision(path)),
          contentSha256: null,
          blobId: null,
        };
      });
  }

  function mockRemoteContent(content: string | null) {
    return mockRemoteFiles((path) =>
      /(?:^|\/)branchforge_(?:variables|stats|definitions)\.rpy$/.test(path)
        ? null
        : content
    );
  }

  async function recordCompletedExport(commitId: string) {
    await db.insert(gitlabSyncOperations).values({
      projectId: testProjectId,
      operation: "EXPORT",
      status: "COMPLETED",
      branch: testBranch,
      commitId,
    });
  }

  const repositoryLinkId = testUuid("68000000", 1);

  async function setupExportRepository() {
    const [link] = await db
      .insert(gitlabRepositories)
      .values({
        id: repositoryLinkId,
        projectId: testProjectId,
        gitlabProjectId: 42,
        repositoryName: "test/repo",
        defaultBranch: testBranch,
      })
      .returning();
    vi.spyOn(gitlabRepoService, "getRepositoryLink").mockResolvedValue(link);
  }

  describe("exportToGitlab", () => {
    beforeEach(setupExportRepository);

    /**
     * The new export pushes only REQUIRED actions: structural pending
     * operations, content-changed files (contentHash differs from the
     * last-pushed local baseline) and generated files. These tests seed a
     * stale lastPushedContentHash so the file counts as content-modified.
     */
    async function makeFileContentModified(fileId: string): Promise<void> {
      await db
        .update(projectFiles)
        .set({ lastPushedContentHash: "stale-pushed-baseline" })
        .where(eq(projectFiles.id, fileId));
    }

    async function setOlderRemoteBaseline(fileId: string): Promise<string> {
      const content = `${testGitlabFile.content}\n# older remote version`;
      await db
        .update(projectFiles)
        .set({
          remoteContent: content,
          remoteContentHash: calculateContentHash(content),
        })
        .where(eq(projectFiles.id, fileId));
      return content;
    }

    it("exports cleaned legacy source files and later Script Mode edits", async () => {
      const sourcePath = "game/variables.rpy";
      const original =
        'default met_sylvie = False\ndefine s = Character("Sylvie")\nlabel start:\n    return';
      const cleaned = extractAndStripRpySymbols(original).cleanedContent;
      const sourceId = testUuid("56000000", 90);
      await db.insert(projectFiles).values({
        id: sourceId,
        projectId: testProjectId,
        source: "GITLAB",
        filePath: sourcePath,
        fileType: "STORY",
        content: cleaned,
        originalContent: original,
        contentHash: calculateContentHash(cleaned),
        lastPushedContentHash: null,
        remoteFilePath: sourcePath,
        remoteContent: null,
        remoteContentHash: null,
      });
      await db.insert(variables).values({
        id: testUuid("76000000", 90),
        projectId: testProjectId,
        key: "met_sylvie",
      });
      await db.insert(characters).values(testCharacter);

      let remoteSource = original;
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockImplementation(async (_projectId, _userId, filePath) => ({
        content: filePath === sourcePath ? remoteSource : null,
        lastCommitId: testCommitId("remote-rev-1"),
        contentSha256: null,
        blobId: null,
      }));
      const commitSpy = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockResolvedValue(testCommitId("commit-managed"));

      const first = await exportToGitlab(testProjectId, testUserId, testBranch);
      expect(first.status, first.errorMessage ?? undefined).toBe("COMPLETED");
      expect(commitSpy.mock.calls[0]?.[4]).toEqual(
        expect.arrayContaining([
          {
            action: "update",
            lastCommitId: testCommitId("remote-rev-1"),
            filePath: sourcePath,
            content: cleaned,
          },
          expect.objectContaining({
            action: "create",
            filePath: "game/branchforge_variables.rpy",
          }),
          expect.objectContaining({
            action: "create",
            filePath: "game/branchforge_definitions.rpy",
          }),
        ])
      );

      const [source] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, sourceId));
      expect(source.remoteContentHash).toBe(calculateContentHash(cleaned));

      remoteSource = cleaned;
      const second = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch
      );
      expect(second.status).toBe("COMPLETED");
      expect(commitSpy).toHaveBeenCalledTimes(2);
      expect(commitSpy.mock.calls[1]?.[4]).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ filePath: sourcePath }),
        ])
      );

      const edited = `${cleaned}\n# local edit`;
      await db
        .update(projectFiles)
        .set({ content: edited, contentHash: calculateContentHash(edited) })
        .where(eq(projectFiles.id, sourceId));
      const third = await exportToGitlab(testProjectId, testUserId, testBranch);
      expect(third.status).toBe("COMPLETED");
      expect(commitSpy.mock.calls[2]?.[4]).toEqual(
        expect.arrayContaining([
          {
            action: "update",
            lastCommitId: testCommitId("remote-rev-1"),
            filePath: sourcePath,
            content: edited,
          },
        ])
      );
    });

    it("exports a Script Mode edit when a legacy file has no sync hashes", async () => {
      const original = "default has_key = False\nlabel start:\n    return";
      const cleaned = extractAndStripRpySymbols(original).cleanedContent;
      const edited = `${cleaned}\n# Script Mode edit`;
      await db
        .update(projectFiles)
        .set({
          filePath: "variables.rpy",
          content: edited,
          contentHash: calculateContentHash(edited),
          originalContent: original,
          lastPushedContentHash: null,
          remoteContent: null,
          remoteContentHash: null,
        })
        .where(eq(projectFiles.id, testGitlabFileId));
      mockRemoteContent(original);
      const commitSpy = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockResolvedValue(testCommitId("commit-legacy-edit"));

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch
      );
      expect(result.status).toBe("COMPLETED");
      expect(commitSpy.mock.calls[0]?.[4]).toEqual(
        expect.arrayContaining([
          {
            action: "update",
            lastCommitId: testCommitId("remote-rev-1"),
            filePath: "variables.rpy",
            content: edited,
          },
        ])
      );
    });

    it("rejects remote drift against a legacy file's original content", async () => {
      const original = "default has_key = False\nlabel start:\n    return";
      const cleaned = extractAndStripRpySymbols(original).cleanedContent;
      await db
        .update(projectFiles)
        .set({
          filePath: "variables.rpy",
          content: cleaned,
          contentHash: calculateContentHash(cleaned),
          originalContent: original,
          lastPushedContentHash: null,
          remoteContent: null,
          remoteContentHash: null,
        })
        .where(eq(projectFiles.id, testGitlabFileId));
      mockRemoteContent(
        'default has_key = False\nlabel start:\n    "Changed remotely"\n    return'
      );
      const commitSpy = vi.spyOn(gitlabFileService, "batchCommitFiles");

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch
      );
      expect(result.status).toBe("FAILED");
      expect(result.errorMessage).toContain("remote file changed");
      expect(commitSpy).not.toHaveBeenCalled();
    });

    it("should export files to GitLab when files exist", async () => {
      vi.spyOn(gitlabFileService, "batchCommitFiles").mockResolvedValue(
        testCommitId("commit123")
      );
      await makeFileContentModified(testGitlabFileId);
      mockRemoteContent(await setOlderRemoteBaseline(testGitlabFileId));

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "Test export"
      );

      expect(result).toMatchObject({
        projectId: testProjectId,
        operation: "EXPORT",
        status: "COMPLETED",
        branch: testBranch,
        conflictCount: 0,
        commitId: testCommitId("commit123"),
      });
      expect(gitlabFileService.batchCommitFiles).toHaveBeenCalledWith(
        testProjectId,
        testUserId,
        testBranch,
        expect.stringContaining("Test export\n\nBranchForge-Export-Attempt:"),
        [
          {
            action: "update",
            lastCommitId: testCommitId("remote-rev-1"),
            filePath: testGitlabFile.filePath,
            content: testGitlabFile.content,
          },
        ],
        undefined,
        expect.objectContaining({
          repository: expect.objectContaining({ repositoryLinkId }),
        })
      );

      // The pushed content advances the local baseline
      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file?.lastPushedContentHash).toBe("hash123");
      expect(file?.remoteFilePath).toBe("game/script.rpy");
    });

    it("preflights a missing branch against the default branch and commits to the new name", async () => {
      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockImplementation(
        async (_projectId, _userId, branch) => {
          if (branch === "feature/labels") {
            throw new NotFoundError("Branch 'feature/labels'");
          }
          return testCommitId("base-sha");
        }
      );
      vi.spyOn(gitlabFileService, "batchCommitFiles").mockResolvedValue(
        testCommitId("commit-new-branch")
      );
      await makeFileContentModified(testGitlabFileId);
      const contentSpy = mockRemoteContent(
        await setOlderRemoteBaseline(testGitlabFileId)
      );

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        "feature/labels",
        "Create branch"
      );

      expect(result).toMatchObject({
        status: "COMPLETED",
        branch: "feature/labels",
        commitId: testCommitId("commit-new-branch"),
      });
      expect(contentSpy).toHaveBeenCalledWith(
        testProjectId,
        testUserId,
        testGitlabFile.filePath,
        testCommitId("base-sha"),
        undefined,
        expect.objectContaining({ repositoryLinkId })
      );
      expect(gitlabFileService.batchCommitFiles).toHaveBeenCalledWith(
        testProjectId,
        testUserId,
        "feature/labels",
        expect.stringContaining("Create branch\n\nBranchForge-Export-Attempt:"),
        [
          {
            action: "update",
            lastCommitId: testCommitId("remote-rev-1"),
            filePath: testGitlabFile.filePath,
            content: testGitlabFile.content,
          },
        ],
        undefined,
        expect.objectContaining({
          repository: expect.objectContaining({ repositoryLinkId }),
        })
      );
    });

    it("fails clearly when the default branch is missing and a new branch cannot be created", async () => {
      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockRejectedValue(
        new NotFoundError("Branch 'main'")
      );
      await makeFileContentModified(testGitlabFileId);

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        "main",
        "Missing default"
      );

      expect(result.status).toBe("FAILED");
      expect(result.errorMessage).toBe(
        "Export failed. The repository default branch was not found, so a new branch cannot be created."
      );
    });

    it("should export empty-string files created locally", async () => {
      const emptyFile = createProjectFileFixture({
        filePath: "game/new_chapter.rpy",
        content: "",
        contentHash: "empty-content-hash",
      });
      await db.insert(projectFiles).values(emptyFile);

      vi.spyOn(gitlabFileService, "batchCommitFiles").mockResolvedValue(
        testCommitId("commit124")
      );
      await makeFileContentModified(testGitlabFileId);
      await db.insert(projectFilePendingOperations).values({
        projectId: testProjectId,
        projectFileId: emptyFile.id,
        operation: "CREATE",
        remoteBasePath: emptyFile.filePath,
        localPath: emptyFile.filePath,
      });
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockImplementation(async (_projectId, _userId, filePath) => ({
        content: filePath === emptyFile.filePath ? null : "",
        lastCommitId: testCommitId("remote-rev-1"),
        contentSha256: null,
        blobId: null,
      }));

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "Test export"
      );

      expect(result).toMatchObject({
        projectId: testProjectId,
        operation: "EXPORT",
        status: "COMPLETED",
        branch: testBranch,
        conflictCount: 0,
      });
      expect(gitlabFileService.batchCommitFiles).toHaveBeenCalledWith(
        testProjectId,
        testUserId,
        testBranch,
        expect.stringContaining("Test export\n\nBranchForge-Export-Attempt:"),
        expect.arrayContaining([
          {
            action: "update",
            lastCommitId: testCommitId("remote-rev-1"),
            filePath: testGitlabFile.filePath,
            content: testGitlabFile.content,
          },
          { action: "create", filePath: "game/new_chapter.rpy", content: "" },
        ]),
        undefined,
        expect.objectContaining({
          repository: expect.objectContaining({ repositoryLinkId }),
        })
      );

      await db.delete(projectFiles).where(eq(projectFiles.id, emptyFile.id));
    });

    it("should handle export when no files exist", async () => {
      mockRemoteFiles(() => null);
      // Delete the gitlab file first
      await db
        .delete(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));

      // Mock the GitLab service (should not be called)
      const batchCommitFilesSpy = vi
        .spyOn(gitlabService, "batchCommitFiles")
        .mockResolvedValue(null);

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "Test export"
      );

      expect(result).toMatchObject({
        projectId: testProjectId,
        operation: "EXPORT",
        status: "COMPLETED",
        branch: testBranch,
        conflictCount: 0,
      });
      expect(batchCommitFilesSpy).not.toHaveBeenCalled();
    });

    it("should handle GitLab API errors", async () => {
      // Mock the GitLab service to throw error
      vi.spyOn(gitlabFileService, "batchCommitFiles").mockRejectedValue(
        new Error("GitLab API Error")
      );
      await makeFileContentModified(testGitlabFileId);
      mockRemoteContent(await setOlderRemoteBaseline(testGitlabFileId));

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "Test export"
      );

      expect(result).toMatchObject({
        projectId: testProjectId,
        operation: "EXPORT",
        status: "FAILED",
        errorMessage: expect.stringContaining(
          "could not verify the previous GitLab push"
        ),
      });

      // Failure preserves pending baselines untouched
      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file?.lastPushedContentHash).toBe("stale-pushed-baseline");
    });

    it("skips identical generated files after a push and still exports later changes", async () => {
      await db
        .insert(variables)
        .values({ projectId: testProjectId, key: "has_key" });
      await db
        .insert(stats)
        .values({ projectId: testProjectId, key: "trust", name: "Trust" });
      await db.insert(characters).values(testCharacter);
      await makeFileContentModified(testGitlabFileId);
      await db
        .update(projectFiles)
        .set({ remoteRevision: testCommitId("script-revision") })
        .where(eq(projectFiles.id, testGitlabFileId));
      const remoteFiles = new Map<string, string>([
        [testGitlabFile.filePath, testGitlabFile.content],
      ]);
      mockRemoteFiles(
        (path) => remoteFiles.get(path) ?? null,
        () => testCommitId("generated-commit")
      );
      const commitSpy = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockImplementation(
          async (_projectId, _userId, _branch, _message, actions) => {
            for (const action of actions) {
              if (action.content !== undefined)
                remoteFiles.set(action.filePath, action.content);
            }
            return testCommitId("generated-commit");
          }
        );
      const first = await exportToGitlab(testProjectId, testUserId, testBranch);
      expect(first.status).toBe("COMPLETED");
      expect(first.noChanges).not.toBe(true);
      expect(commitSpy.mock.calls[0][4]).toHaveLength(3);
      expect(
        commitSpy.mock.calls[0][4].every((action) => action.action === "create")
      ).toBe(true);

      const [scriptFile] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(scriptFile.lastPushedContentHash).toBe(testGitlabFile.contentHash);
      expect(scriptFile.remoteRevision).toBe(testCommitId("script-revision"));

      const second = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch
      );
      expect(second).toMatchObject({ status: "COMPLETED", noChanges: true });
      expect(commitSpy).toHaveBeenCalledTimes(1);

      await db
        .update(variables)
        .set({ key: "has_map" })
        .where(eq(variables.projectId, testProjectId));
      const third = await exportToGitlab(testProjectId, testUserId, testBranch);
      expect(third.status).toBe("COMPLETED");
      expect(commitSpy).toHaveBeenCalledTimes(2);
      expect(commitSpy.mock.calls[1][4]).toEqual([
        expect.objectContaining({
          action: "update",
          filePath: "game/branchforge_variables.rpy",
        }),
      ]);
    });

    it("clears the last variable, stat and character in the same commit as source changes", async () => {
      const [variable] = await db
        .insert(variables)
        .values({
          projectId: testProjectId,
          key: "unused_flag",
        })
        .returning();
      const [stat] = await db
        .insert(stats)
        .values({
          projectId: testProjectId,
          key: "unused_stat",
          name: "Unused Stat",
        })
        .returning();
      await db.insert(characters).values(testCharacter);

      const sourcePath = testGitlabFile.filePath;
      const remote = new Map([[sourcePath, testGitlabFile.content]]);
      const revisions = new Map([
        [sourcePath, testCommitId("source-revision")],
      ]);
      mockRemoteFiles(
        (path) => remote.get(path) ?? null,
        (path) => revisions.get(path)!
      );
      let commits = 0;
      const commitSpy = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockImplementation(
          async (_projectId, _userId, _branch, _message, actions) => {
            const revision = testCommitId(`generated-${++commits}`);
            for (const action of actions) {
              remote.set(action.filePath, action.content!);
              revisions.set(action.filePath, revision);
            }
            return revision;
          }
        );

      const push = () => exportToGitlab(testProjectId, testUserId, testBranch);
      expect(await push()).toMatchObject({
        status: "COMPLETED",
        commitId: testCommitId("generated-1"),
      });
      const categories = [
        [
          "game/branchforge_variables.rpy",
          "default unused_flag = False",
          generateVariablesFile([]),
        ],
        [
          "game/branchforge_stats.rpy",
          "default unused_stat = 0",
          generateStatsFile([]),
        ],
        [
          "game/branchforge_definitions.rpy",
          "define s =",
          generateCharacterDefinitionsFile([]),
        ],
      ];
      for (const [path, declaration] of categories) {
        expect(remote.get(path)).toContain(declaration);
      }

      await deleteVariable(variable.id, testUserId);
      await statsService.deleteStat(stat.id, testUserId);
      await charactersService.deleteCharacter(testCharacter.id, testUserId);
      const updatedScript = testGitlabFile.content + "\n# local edit";
      await db
        .update(projectFiles)
        .set({
          content: updatedScript,
          contentHash: calculateContentHash(updatedScript),
          lastPushedContentHash: testGitlabFile.contentHash,
          remoteContentHash: calculateContentHash(testGitlabFile.content),
        })
        .where(eq(projectFiles.id, testGitlabFileId));

      expect(await push()).toMatchObject({
        status: "COMPLETED",
        commitId: testCommitId("generated-2"),
      });
      expect(commitSpy.mock.calls[1][4]).toEqual([
        {
          action: "update",
          filePath: sourcePath,
          content: updatedScript,
          lastCommitId: testCommitId("source-revision"),
        },
        ...categories.map(([filePath, , content]) => ({
          action: "update",
          filePath,
          content,
          lastCommitId: testCommitId("generated-1"),
        })),
      ]);
      for (const [path, , empty] of categories) {
        expect(remote.get(path)).toBe(empty);
      }
      expect(await push()).toMatchObject({
        status: "COMPLETED",
        noChanges: true,
      });
      expect(commitSpy).toHaveBeenCalledTimes(2);
    });

    it("clears the old generated path when the source prefix changes before the last variable is deleted", async () => {
      const originalSource = "script.rpy";
      const newSource = testGitlabFile.filePath;
      const originalGenerated = "branchforge_variables.rpy";
      const newGenerated = "game/branchforge_variables.rpy";
      const empty = generateVariablesFile([]);
      await db
        .update(projectFiles)
        .set({
          filePath: originalSource,
          remoteFilePath: originalSource,
          remoteContent: testGitlabFile.content,
          remoteContentHash: calculateContentHash(testGitlabFile.content),
          lastPushedContentHash: testGitlabFile.contentHash,
        })
        .where(eq(projectFiles.id, testGitlabFileId));
      const [variable] = await db
        .insert(variables)
        .values({ projectId: testProjectId, key: "unused_flag" })
        .returning();

      const remote = new Map([
        [originalSource, { content: testGitlabFile.content, revision: "base" }],
      ]);
      mockRemoteFiles(
        (path) => remote.get(path)?.content ?? null,
        (path) => remote.get(path)!.revision
      );
      let commits = 0;
      const commitSpy = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockImplementation(
          async (_projectId, _userId, _branch, _message, actions) => {
            const revision = testCommitId(`layout-${++commits}`);
            for (const action of actions) {
              if (action.previousPath) remote.delete(action.previousPath);
              remote.set(action.filePath, {
                content: action.content!,
                revision,
              });
            }
            return revision;
          }
        );

      const push = () => exportToGitlab(testProjectId, testUserId, testBranch);
      expect(await push()).toMatchObject({
        status: "COMPLETED",
        commitId: testCommitId("layout-1"),
      });
      expect(remote.get(originalGenerated)?.content).toContain(
        "default unused_flag = False"
      );

      await renameProjectFile(testGitlabFileId, testUserId, newSource);
      const originalExport = remote.get(originalGenerated)!;
      remote.set(originalGenerated, {
        content: originalExport.content.replaceAll("\n", "\r\n"),
        revision: "manual-line-ending-edit",
      });
      expect(await push()).toMatchObject({
        status: "FAILED",
        errorMessage: expect.stringContaining(originalGenerated),
      });
      expect(commitSpy).toHaveBeenCalledOnce();
      remote.set(originalGenerated, originalExport);
      expect(await push()).toMatchObject({
        status: "COMPLETED",
        commitId: testCommitId("layout-2"),
      });
      expect(commitSpy.mock.calls[1][4]).toEqual([
        expect.objectContaining({
          action: "move",
          previousPath: originalSource,
          filePath: newSource,
        }),
        expect.objectContaining({ action: "create", filePath: newGenerated }),
        {
          action: "update",
          filePath: originalGenerated,
          content: empty,
          lastCommitId: testCommitId("layout-1"),
        },
      ]);
      expect(remote.get(originalGenerated)?.content).toBe(empty);

      await deleteVariable(variable.id, testUserId);
      expect(await push()).toMatchObject({
        status: "COMPLETED",
        commitId: testCommitId("layout-3"),
      });
      expect(remote.get(newGenerated)?.content).toBe(empty);
      expect(remote.get(originalGenerated)?.content).toBe(empty);
    });

    it("leaves comments at an empty category's path and skips absent files", async () => {
      mockRemoteFiles((path) =>
        path === "game/branchforge_variables.rpy"
          ? "  # handwritten notes\r\n  \r\n"
          : null
      );
      const commitSpy = vi.spyOn(gitlabFileService, "batchCommitFiles");
      expect(
        await exportToGitlab(testProjectId, testUserId, testBranch)
      ).toMatchObject({
        status: "COMPLETED",
        noChanges: true,
      });
      expect(commitSpy).not.toHaveBeenCalled();
    });

    it("advances a no-op local baseline without overwriting the remote revision", async () => {
      const localContent = `default has_key = False\n${testGitlabFile.content}`;
      const exportedContent =
        extractAndStripRpySymbols(localContent).cleanedContent;
      await db
        .update(projectFiles)
        .set({
          content: localContent,
          contentHash: calculateContentHash(localContent),
          lastPushedContentHash: "stale-baseline",
          remoteContent: exportedContent,
          remoteContentHash: calculateContentHash(exportedContent),
          remoteRevision: testCommitId("existing-revision"),
        })
        .where(eq(projectFiles.id, testGitlabFileId));
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockImplementation(async (_projectId, _userId, filePath) => ({
        content:
          filePath === "game/branchforge_variables.rpy"
            ? generateVariablesFile([{ key: "has_key" }])
            : filePath === testGitlabFile.filePath
              ? exportedContent
              : null,
        lastCommitId: testCommitId("remote-rev-1"),
        contentSha256: null,
        blobId: null,
      }));
      const commitSpy = vi.spyOn(gitlabFileService, "batchCommitFiles");
      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch
      );
      expect(result).toMatchObject({ status: "COMPLETED", noChanges: true });
      expect(commitSpy).not.toHaveBeenCalled();
      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file.lastPushedContentHash).toBe(
        calculateContentHash(localContent)
      );
      expect(file.remoteRevision).toBe(testCommitId("existing-revision"));
      expect(file.remoteContent).toBe(exportedContent);
    });

    it("does not replace a newer tracked baseline with a previously planned no-op", async () => {
      await makeFileContentModified(testGitlabFileId);
      const sourcePath = testGitlabFile.filePath;
      const newerContent = "# from completed concurrent export";
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockImplementation(async (_project, _user, path) => {
        if (path === sourcePath) {
          await db
            .update(projectFiles)
            .set({
              remoteRevision: testCommitId("concurrent-commit"),
              remoteContent: newerContent,
              remoteContentHash: calculateContentHash(newerContent),
            })
            .where(eq(projectFiles.id, testGitlabFileId));
        }
        return {
          content: path === sourcePath ? testGitlabFile.content : null,
          lastCommitId: testCommitId("older-revision"),
          contentSha256: null,
          blobId: null,
        };
      });
      expect(
        await exportToGitlab(testProjectId, testUserId, testBranch)
      ).toMatchObject({ status: "FAILED" });
      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file).toMatchObject({
        remoteRevision: testCommitId("concurrent-commit"),
        remoteContent: newerContent,
      });
    });

    it("preserves label and line edits made after the no-op export plan", async () => {
      await makeFileContentModified(testGitlabFileId);
      await db
        .insert(labelsTable)
        .values({ ...testScene, contentHash: "old-label" });
      const lineId = testUuid("37000000", 123);
      await db.insert(labelLines).values({
        id: lineId,
        labelId: testScene.id,
        sequence: 1,
        contentType: "DIALOGUE",
        content: "old text",
        contentHash: "old-line",
        isDirty: true,
      });
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockImplementation(async (_project, _user, path) => {
        if (path === testGitlabFile.filePath) {
          await db
            .update(labelsTable)
            .set({ contentHash: "newer-label" })
            .where(eq(labelsTable.id, testScene.id));
          await db
            .update(labelLines)
            .set({ contentHash: "newer-line", content: "newer text" })
            .where(eq(labelLines.id, lineId));
        }
        return {
          content:
            path === testGitlabFile.filePath ? testGitlabFile.content : null,
          lastCommitId: testCommitId("existing-sha"),
          contentSha256: null,
          blobId: null,
        };
      });
      expect(
        await exportToGitlab(testProjectId, testUserId, testBranch)
      ).toMatchObject({ status: "COMPLETED", noChanges: true });
      const [label] = await db
        .select()
        .from(labelsTable)
        .where(eq(labelsTable.id, testScene.id));
      const [line] = await db
        .select()
        .from(labelLines)
        .where(eq(labelLines.id, lineId));
      expect(label.lastSyncedHash).toBeNull();
      expect(line).toMatchObject({
        content: "newer text",
        lastSyncedHash: null,
        isDirty: true,
      });
    });

    it("does not log snapshot payloads when storing an export attempt fails", async () => {
      await db
        .insert(variables)
        .values({ projectId: testProjectId, key: "attempt_flag" });
      mockRemoteFiles(() => null);
      const sensitive = "CONFIDENTIAL-EXPORT-BODY";
      vi.spyOn(
        gitlabExportAttemptService,
        "prepareExportAttempt"
      ).mockRejectedValueOnce(
        new Error(`Failed query: insert attempt\nparams: ${sensitive}`)
      );
      const log = vi.spyOn(logger, "logError");
      try {
        expect(
          await exportToGitlab(testProjectId, testUserId, testBranch)
        ).toMatchObject({ status: "FAILED" });
        const event = log.mock.calls.find(
          ([name]) => name === "gitlab_export.failed"
        );
        expect(event).toEqual([
          "gitlab_export.failed",
          expect.objectContaining({
            projectId: testProjectId,
            errorMessage: expect.any(String),
          }),
        ]);
        expect(JSON.stringify(event)).not.toContain(sensitive);
      } finally {
        log.mockRestore();
      }
    });

    it("does not create a new branch for an identical export", async () => {
      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockImplementation(
        async (_projectId, _userId, branch) => {
          if (branch === "feature/no-changes")
            throw new NotFoundError("Branch");
          return testCommitId("base-sha");
        }
      );
      await makeFileContentModified(testGitlabFileId);
      mockRemoteContent(testGitlabFile.content);
      const commitSpy = vi.spyOn(gitlabFileService, "batchCommitFiles");
      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        "feature/no-changes"
      );
      expect(result).toMatchObject({ status: "COMPLETED", noChanges: true });
      expect(commitSpy).not.toHaveBeenCalled();
      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file.remoteBranch).toBe("main");
    });

    it("rejects remote drift even when desired content already matches GitLab", async () => {
      await makeFileContentModified(testGitlabFileId);
      await setOlderRemoteBaseline(testGitlabFileId);
      mockRemoteContent(testGitlabFile.content);
      const commitSpy = vi.spyOn(gitlabFileService, "batchCommitFiles");
      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch
      );
      expect(result.status).toBe("FAILED");
      expect(result.errorMessage).toContain("remote file changed");
      expect(commitSpy).not.toHaveBeenCalled();
    });

    it.each(["save", "current"])(
      "exports unpromoted defaults from %s content in the same GitLab commit",
      async (kind) => {
        vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockImplementation(
          parseRealRPY
        );
        await db
          .update(projectFiles)
          .set({
            originalContent: testGitlabFile.content,
            remoteContent: testGitlabFile.content,
            remoteContentHash: calculateContentHash(testGitlabFile.content),
            lastPushedContentHash: calculateContentHash(testGitlabFile.content),
          })
          .where(eq(projectFiles.id, testGitlabFileId));
        const source = `default baked_dialogue_visible = False\n${testGitlabFile.content}`;
        if (kind === "save") {
          await updateFileContent(testGitlabFileId, testUserId, source);
        } else {
          await db
            .update(projectFiles)
            .set({
              content: source,
              contentHash: calculateContentHash(source),
            })
            .where(eq(projectFiles.id, testGitlabFileId));
        }
        vi.spyOn(
          gitlabRepoService,
          "getFileContentWithMetadata"
        ).mockImplementation(async (_projectId, _userId, filePath) => ({
          content:
            filePath === testGitlabFile.filePath
              ? testGitlabFile.content
              : null,
          lastCommitId: testCommitId("remote-rev-1"),
          contentSha256: null,
          blobId: null,
        }));
        const commit = vi
          .spyOn(gitlabFileService, "batchCommitFiles")
          .mockResolvedValue(testCommitId("commit-defaults"));
        const result = await exportToGitlab(
          testProjectId,
          testUserId,
          testBranch
        );
        expect(result.status, result.errorMessage ?? undefined).toBe(
          "COMPLETED"
        );
        const actions = commit.mock.calls[0]?.[4] ?? [];
        const generated = actions.find(
          (action) => action.filePath === "game/branchforge_variables.rpy"
        );
        const story = actions.find(
          (action) => action.filePath === testGitlabFile.filePath
        );
        expect(generated?.action).toBe("create");
        expect(generated?.content).toContain(
          "default baked_dialogue_visible = False"
        );
        expect(story?.content).toBeDefined();
        expect(story?.content).not.toContain(
          "default baked_dialogue_visible ="
        );
        expect(commit).toHaveBeenCalledTimes(1);
      }
    );

    it("creates generated files when absent and updates them after export", async () => {
      await db.insert(variables).values({
        id: testUuid("76000000", 1),
        projectId: testProjectId,
        key: "met_sylvie",
        description: "Met Sylvie",
        category: "story",
      });
      await makeFileContentModified(testGitlabFileId);

      let priorGeneratedContent: string | null = null;
      mockRemoteFiles(
        (path) => {
          if (path === "game/branchforge_variables.rpy")
            return priorGeneratedContent;
          return path === testGitlabFile.filePath
            ? testGitlabFile.content
            : null;
        },
        () => testCommitId("commit-generated")
      );
      const batchCommitFilesSpy = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockResolvedValue(testCommitId("commit-generated"));

      await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "First generated export"
      );
      expect(batchCommitFilesSpy.mock.calls[0]?.[4]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: "create",
            filePath: "game/branchforge_variables.rpy",
          }),
        ])
      );

      priorGeneratedContent = batchCommitFilesSpy.mock.calls[0][4][0].content!;
      await db
        .update(variables)
        .set({ authoredDefault: true })
        .where(eq(variables.projectId, testProjectId));
      await makeFileContentModified(testGitlabFileId);
      await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "Repeat generated export"
      );
      expect(batchCommitFilesSpy.mock.calls[1]?.[4]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            action: "update",
            filePath: "game/branchforge_variables.rpy",
          }),
        ])
      );
    });

    it("should generate default commit message when not provided", async () => {
      vi.spyOn(gitlabFileService, "batchCommitFiles").mockResolvedValue(
        testCommitId("commit125")
      );
      await makeFileContentModified(testGitlabFileId);
      mockRemoteContent(await setOlderRemoteBaseline(testGitlabFileId));

      await exportToGitlab(testProjectId, testUserId, testBranch);

      expect(gitlabFileService.batchCommitFiles).toHaveBeenCalled();
      const calls = (gitlabFileService.batchCommitFiles as any).mock.calls;
      // batchCommitFiles(projectId, userId, branch, commitMessage, actions)
      // The commit message is at index 3
      expect(calls.length).toBeGreaterThan(0);
      const commitMessage = calls[0][3];
      expect(commitMessage).toMatch(/Export from BranchForge -/);
    });

    it("should export multiple files", async () => {
      // Create additional gitlab files
      const testGitlabFile2 = createProjectFileFixture({
        filePath: "game/chapter1.rpy",
        content: 'label chapter1:\n    "Content"\n    return',
      });
      await db.insert(projectFiles).values(testGitlabFile2);

      const batchCommitFilesSpy = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockResolvedValue(testCommitId("commit126"));
      await makeFileContentModified(testGitlabFileId);
      await makeFileContentModified(testGitlabFile2.id);
      mockRemoteContent(await setOlderRemoteBaseline(testGitlabFileId));

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "Test export"
      );

      expect(result.status).toBe("COMPLETED");
      expect(batchCommitFilesSpy).toHaveBeenCalledTimes(1);
      const callArgs = batchCommitFilesSpy.mock.calls[0];
      expect(callArgs[4]).toHaveLength(2);

      // Cleanup
      await db
        .delete(projectFiles)
        .where(eq(projectFiles.id, testGitlabFile2.id));
    });

    it("should advance lastSyncedHash baseline after successful export", async () => {
      // Create a label with initial lastSyncedHash different from contentHash
      const initialContentHash = "initial-content-hash";
      const initialLastSyncedHash = "old-baseline-hash";
      const lineContentHash = "line-content-hash";
      const lineLastSyncedHash = "old-line-baseline-hash";

      await db.insert(labelsTable).values({
        ...testScene,
        contentHash: initialContentHash,
        lastSyncedHash: initialLastSyncedHash,
        syncStatus: "MODIFIED_LOCAL",
      });

      // Create label lines with different hashes
      await db.insert(labelLines).values({
        id: testUuid("46000000", 1),
        labelId: testScene.id,
        sequence: 1,
        contentType: "NARRATION" as const,
        content: "Test content",
        contentHash: lineContentHash,
        lastSyncedHash: lineLastSyncedHash,
        lastSyncedAt: new Date("2024-01-01"),
        isDirty: true,
        visualType: "GENERATED" as const,
      });

      // Mock the GitLab service
      vi.spyOn(gitlabFileService, "batchCommitFiles").mockResolvedValue(
        testCommitId("commit127")
      );
      await makeFileContentModified(testGitlabFileId);
      mockRemoteContent(testGitlabFile.content);

      // Perform export
      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "Test export"
      );

      expect(result.status).toBe("COMPLETED");

      // Verify label's lastSyncedHash was advanced to contentHash
      const [updatedLabel] = await db
        .select()
        .from(labelsTable)
        .where(eq(labelsTable.id, testScene.id));
      expect(updatedLabel).toBeDefined();
      expect(updatedLabel?.lastSyncedHash).toBe(initialContentHash);
      expect(updatedLabel?.syncStatus).toBe("SYNCED");

      // Verify label_lines' lastSyncedHash was advanced to contentHash
      const [updatedLine] = await db
        .select()
        .from(labelLines)
        .where(eq(labelLines.labelId, testScene.id));
      expect(updatedLine).toBeDefined();
      expect(updatedLine?.lastSyncedHash).toBe(lineContentHash);
      expect(updatedLine?.isDirty).toBe(false);
      expect(updatedLine?.lastSyncedAt).toBeDefined();
      expect(updatedLine?.lastSyncedAt?.getTime()).toBeGreaterThan(
        new Date("2024-01-01").getTime()
      );
    });

    it("should skip labels with null contentHash (regression: F11)", async () => {
      // Insert a label with non-null contentHash (control)
      const initialContentHash = "control-content-hash";
      await db.insert(labelsTable).values({
        ...testScene,
        contentHash: initialContentHash,
        lastSyncedHash: "old-baseline",
        syncStatus: "MODIFIED_LOCAL",
      });

      // Insert a second label with null contentHash
      const nullHashLabelId = testUuid("26000000", 2);
      await db.insert(labelsTable).values({
        id: nullHashLabelId,
        projectId: testProjectId,
        title: "null_hash_label",
        labelName: "null_hash_label",
        labelPosition: 1,
        labelNumber: 2,
        sequenceOrder: 1,
        status: "DRAFT" as const,
        conditions: {},
        effects: {},
        projectFileId: testGitlabFileId,
        contentHash: null,
        lastSyncedHash: null,
        syncStatus: "MODIFIED_LOCAL",
        route: "COMMON" as const,
      });

      // Insert a label line for the null-hash label
      await db.insert(labelLines).values({
        id: testUuid("46000000", 9),
        labelId: nullHashLabelId,
        sequence: 1,
        contentType: "NARRATION" as const,
        content: "Null hash line content",
        contentHash: "null-hash-line-ch",
        lastSyncedHash: null,
        isDirty: true,
        visualType: "GENERATED" as const,
      });

      // Mock the GitLab service
      vi.spyOn(gitlabFileService, "batchCommitFiles").mockResolvedValue(
        testCommitId("commit128")
      );
      await makeFileContentModified(testGitlabFileId);
      mockRemoteContent(testGitlabFile.content);

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "Test export"
      );

      try {
        expect(result.status).toBe("COMPLETED");

        // Verify: null-hash label was NOT synced
        const [nullHashLabel] = await db
          .select()
          .from(labelsTable)
          .where(eq(labelsTable.id, nullHashLabelId));
        expect(nullHashLabel).toBeDefined();
        expect(nullHashLabel?.lastSyncedHash).toBeNull();
        expect(nullHashLabel?.syncStatus).toBe("MODIFIED_LOCAL");

        // Verify: null-hash label's line baseline was NOT cleared
        const [nullHashLine] = await db
          .select()
          .from(labelLines)
          .where(eq(labelLines.labelId, nullHashLabelId));
        expect(nullHashLine).toBeDefined();
        expect(nullHashLine?.lastSyncedHash).toBeNull();
        expect(nullHashLine?.isDirty).toBe(true);

        // Verify: control label with non-null contentHash WAS synced
        const [controlLabel] = await db
          .select()
          .from(labelsTable)
          .where(eq(labelsTable.id, testScene.id));
        expect(controlLabel).toBeDefined();
        expect(controlLabel?.lastSyncedHash).toBe(initialContentHash);
        expect(controlLabel?.syncStatus).toBe("SYNCED");
      } finally {
        // Cleanup the additional data — always runs, even on assertion failures
        await db
          .delete(labelLines)
          .where(eq(labelLines.labelId, nullHashLabelId));
        await db.delete(labelsTable).where(eq(labelsTable.id, nullHashLabelId));
      }
    });

    it.each([false, true])(
      "keeps protected source verbatim and preserves clean generated paths (already clean: %s)",
      async (alreadyClean) => {
        const raw =
          'default quick_menu = True\n\nscreen quick_menu():\n    text "Menu"\n';
        await db
          .delete(variables)
          .where(eq(variables.projectId, testProjectId));
        await db
          .update(projectFiles)
          .set({
            filePath: "game/gui.rpy",
            fileType: "STORY",
            content: raw,
            contentHash: calculateContentHash(raw),
            originalContent: raw,
            lastPushedContentHash: calculateContentHash(raw),
            remoteFilePath: "game/gui.rpy",
            remoteContent: raw,
            remoteContentHash: calculateContentHash(raw),
          })
          .where(eq(projectFiles.id, testGitlabFileId));
        // Stale DB row left behind by an earlier import of the generated
        // file or a previous parser version.
        await db.insert(variables).values({
          id: testUuid("76000000", 42),
          projectId: testProjectId,
          key: "quick_menu",
        });

        await recordCompletedExport(testCommitId("remote-rev-stale"));
        vi.spyOn(
          gitlabRepoService,
          "getFileContentWithMetadata"
        ).mockImplementation(async (_p, _u, filePath) => ({
          content:
            filePath === "game/branchforge_variables.rpy"
              ? alreadyClean
                ? "# Handwritten notes\n"
                : generateVariablesFile([{ key: "quick_menu" }])
              : filePath === "game/gui.rpy"
                ? raw
                : null,
          lastCommitId: testCommitId("remote-rev-stale"),
          contentSha256: null,
          blobId: null,
        }));
        const commitSpy = vi
          .spyOn(gitlabFileService, "batchCommitFiles")
          .mockResolvedValue(testCommitId("commit-stale-generated"));

        const result = await exportToGitlab(
          testProjectId,
          testUserId,
          testBranch,
          "Stale generated push"
        );

        expect(result.status, result.errorMessage ?? undefined).toBe(
          "COMPLETED"
        );
        if (alreadyClean) {
          expect(result.noChanges).toBe(true);
          expect(commitSpy).not.toHaveBeenCalled();
          return;
        }

        const actions = commitSpy.mock.calls[0]?.[4] as Array<{
          action: string;
          filePath: string;
          content?: string;
        }>;
        // The protected file itself stays untouched on the remote.
        expect(
          actions.find((a) => a.filePath === "game/gui.rpy")
        ).toBeUndefined();

        // The stale generated copy is overwritten WITHOUT the source-owned
        // declaration, so no duplicate quick_menu remains on the remote.
        const generatedUpdate = actions.find(
          (a) => a.filePath === "game/branchforge_variables.rpy"
        );
        expect(generatedUpdate).toBeDefined();
        expect(generatedUpdate?.action).toBe("update");
        expect(generatedUpdate?.content).not.toContain("quick_menu");

        // Row data remains untouched — no DB deletion of source values.
        const [staleRow] = await db
          .select()
          .from(variables)
          .where(
            and(
              eq(variables.projectId, testProjectId),
              eq(variables.key, "quick_menu")
            )
          );
        expect(staleRow).toBeDefined();
      }
    );

    it("exports the default-policy unknown-speaker character without a source declaration", async () => {
      // User fixture: a DB row `u` / `???` / `#E4E4E4` with no source
      // declaration must render in branchforge_definitions.rpy now that
      // the automatic exclusions are exactly `narrator` and `extend`.
      await db.insert(characters).values({
        projectId: testProjectId,
        renpyTag: "u",
        name: "???",
        displayName: "???",
        nameType: "unknown",
        color: "#E4E4E4",
      });
      await db.insert(characters).values({
        projectId: testProjectId,
        renpyTag: "n",
        name: "N",
        displayName: "N",
        nameType: "literal",
        color: "#cfcfcf",
      });
      const commitSpy = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockResolvedValue(testCommitId("commit-u"));
      mockRemoteContent(null);

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch
      );
      expect(result.status, result.errorMessage ?? undefined).toBe("COMPLETED");

      const actions = commitSpy.mock.calls[0]?.[4] as Array<{
        action: string;
        filePath: string;
        content?: string;
      }>;
      const definitions = actions.find(
        (a) => a.filePath === "game/branchforge_definitions.rpy"
      );
      expect(definitions).toBeDefined();
      expect(definitions?.content).toContain(
        'define u = Character("???", color="#E4E4E4")'
      );
      expect(definitions?.content).toContain(
        'define n = Character("N", color="#cfcfcf")'
      );
      for (const tag of ["u", "n"]) {
        const declarations = actions.flatMap(
          (action) =>
            (action.content ?? "").match(
              new RegExp(`^define ${tag} = Character`, "gm")
            ) ?? []
        );
        expect(declarations).toHaveLength(1);
      }
    });

    it("fails the export with an actionable conflict when an explicitly excluded character has no source declaration", async () => {
      // Legacy project: stored explicit exclusions still contain `u`,
      // and a DB row exists without any source declaration. The export
      // must conflict before any remote write instead of silently
      // dropping the row.
      await db.insert(projectSettings).values({
        projectId: testProjectId,
        excludedCharacterTags: ["narrator", "u"],
      });
      await db.insert(characters).values({
        projectId: testProjectId,
        renpyTag: "u",
        name: "???",
        displayName: "???",
        nameType: "unknown",
        color: "#E4E4E4",
        sourceDefinition: {
          declaration: 'define u = Character("???", color="#E4E4E4")',
          name: "???",
          nameType: "unknown",
          color: "#E4E4E4",
        },
      });
      const commitSpy = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockResolvedValue(testCommitId("commit-conflict"));
      mockRemoteContent(null);

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch
      );
      expect(result.status).toBe("FAILED");
      expect(result.errorMessage).toContain(
        "Some excluded characters have no source declaration"
      );
      expect(result.errorMessage).toContain("excluded character tags");
      expect(commitSpy).not.toHaveBeenCalled();
    });

    it("exports an explicitly excluded character whose declaration is preserved in source", async () => {
      const sourceWithU =
        'define u = Character("???", color="#E4E4E4")\n' +
        testGitlabFile.content;
      await db
        .update(projectFiles)
        .set({
          content: sourceWithU,
          contentHash: calculateContentHash(sourceWithU),
        })
        .where(eq(projectFiles.id, testGitlabFileId));
      await db.insert(projectSettings).values({
        projectId: testProjectId,
        excludedCharacterTags: ["narrator", "u"],
      });
      await db.insert(characters).values({
        projectId: testProjectId,
        renpyTag: "u",
        name: "???",
        displayName: "???",
        nameType: "unknown",
        color: "#E4E4E4",
      });
      const commitSpy = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockResolvedValue(testCommitId("commit-preserved"));
      mockRemoteContent(sourceWithU);

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch
      );
      expect(result.status, result.errorMessage ?? undefined).toBe("COMPLETED");

      // The excluded declaration stays source-owned: no generated
      // definition for `u` may be pushed.
      const actions = commitSpy.mock.calls[0]?.[4] as Array<{
        action: string;
        filePath: string;
        content?: string;
      }>;
      for (const action of actions) {
        if (action.filePath.endsWith("branchforge_definitions.rpy")) {
          expect(action.content ?? "").not.toContain("define u = Character");
        }
      }
      // The user file is not rewritten without its declaration.
      const userFileAction = actions.find(
        (a) => a.filePath === testGitlabFile.filePath
      );
      if (userFileAction) {
        expect(userFileAction.content).toContain("define u = Character");
      }
    });
  });

  describe("exportToGitlab structural push", () => {
    beforeEach(setupExportRepository);
    async function insertPendingOp(
      values: Omit<
        typeof projectFilePendingOperations.$inferInsert,
        "id" | "createdAt" | "updatedAt" | "deletedLabelIds" | "deletedLineIds"
      >
    ) {
      const [op] = await db
        .insert(projectFilePendingOperations)
        .values(values)
        .returning();
      return op!;
    }

    afterEach(async () => {
      await db
        .delete(projectFilePendingOperations)
        .where(eq(projectFilePendingOperations.projectId, testProjectId));
    });

    it("pushes explicit create/move/delete actions in ONE commit including casing-only two-step moves on a non-default branch", async () => {
      const createdFile = createProjectFileFixture({
        filePath: "game/new.rpy",
        content: 'label new:\n    "New"\n    return',
        contentHash: "hash-new",
      });
      await db.insert(projectFiles).values(createdFile);

      const renamedFile = createProjectFileFixture({
        id: testUuid("56000000", 90),
        filePath: "game/renamed_dst.rpy",
        content: 'label renamed:\n    "Renamed"\n    return',
        contentHash: "hash-renamed",
      });
      await db.insert(projectFiles).values(renamedFile);

      const casingFile = createProjectFileFixture({
        id: testUuid("56000000", 91),
        filePath: "game/Cased.rpy",
        content: "label cased:\n    return",
        contentHash: "hash-cased",
      });
      await db.insert(projectFiles).values(casingFile);

      const tombstonedFile = {
        ...createProjectFileFixture({
          id: testUuid("56000000", 92),
          filePath: "game/old.rpy",
          content: "label old:\n    return",
          contentHash: "hash-old",
        }),
        deletedAt: new Date(),
      };
      await db.insert(projectFiles).values(tombstonedFile);

      await insertPendingOp({
        projectId: testProjectId,
        projectFileId: createdFile.id,
        operation: "CREATE",
        remoteBasePath: "game/new.rpy",
        localPath: "game/new.rpy",
      });
      await insertPendingOp({
        projectId: testProjectId,
        projectFileId: renamedFile.id,
        operation: "RENAME",
        remoteBasePath: "game/renamed_src.rpy",
        localPath: "game/renamed_dst.rpy",
      });
      await insertPendingOp({
        projectId: testProjectId,
        projectFileId: casingFile.id,
        operation: "RENAME",
        remoteBasePath: "game/cased.rpy",
        localPath: "game/Cased.rpy",
      });
      await insertPendingOp({
        projectId: testProjectId,
        projectFileId: tombstonedFile.id,
        operation: "DELETE",
        remoteBasePath: "game/old.rpy",
        localPath: "game/old.rpy",
      });

      const batchSpy = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockResolvedValue(testCommitId("commit-xyz"));

      // Preflight: existing sources exist remotely with no stored baseline
      // (legacy rows), create destination does not exist yet.
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockImplementation(async (_p, _u, filePath) => {
        if (filePath === "game/new.rpy") {
          return {
            content: null,
            lastCommitId: null,
            contentSha256: null,
            blobId: null,
          };
        }
        if (
          filePath === "game/renamed_src.rpy" ||
          filePath === "game/cased.rpy" ||
          filePath === "game/old.rpy"
        ) {
          return {
            content: "remote-content",
            lastCommitId: testCommitId("remote-rev"),
            contentSha256: null,
            blobId: null,
          };
        }
        return {
          content: null,
          lastCommitId: null,
          contentSha256: null,
          blobId: null,
        };
      });

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        "feature/non-default",
        "Structural push"
      );

      expect(result.status).toBe("COMPLETED");
      expect(result.commitId).toBe(testCommitId("commit-xyz"));

      expect(batchSpy).toHaveBeenCalledTimes(1);
      const actions = batchSpy.mock.calls[0]![4]!;
      const byPath = new Map(
        actions.map(
          (a: { action: string; filePath: string; previousPath?: string }) => [
            `${a.action}:${a.filePath}`,
            a,
          ]
        )
      );

      // Explicit create for the pending CREATE
      expect(byPath.get("create:game/new.rpy")).toMatchObject({
        action: "create",
        filePath: "game/new.rpy",
      });

      // Move with content change for the pending RENAME
      expect(byPath.get("move:game/renamed_dst.rpy")).toMatchObject({
        action: "move",
        previousPath: "game/renamed_src.rpy",
        filePath: "game/renamed_dst.rpy",
      });

      // Casing-only rename: deterministic temporary two-step move
      expect(
        byPath.get("move:game/Cased.rpy.branchforge-casing-move-tmp")
      ).toBeDefined();
      expect(byPath.get("move:game/Cased.rpy")).toMatchObject({
        action: "move",
        previousPath: "game/Cased.rpy.branchforge-casing-move-tmp",
        filePath: "game/Cased.rpy",
      });

      // Delete for the tombstoned file
      expect(byPath.get("delete:game/old.rpy")).toMatchObject({
        action: "delete",
        filePath: "game/old.rpy",
      });

      // Finalization: tombstone permanently removed, baselines advanced
      const [tombstone] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, tombstonedFile.id));
      expect(tombstone).toBeUndefined();

      const [renamedRow] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, renamedFile.id));
      expect(renamedRow?.lastPushedContentHash).toBe("hash-renamed");

      const pendingRows = await db
        .select()
        .from(projectFilePendingOperations)
        .where(eq(projectFilePendingOperations.projectId, testProjectId));
      expect(pendingRows).toHaveLength(0);
    });

    it("fails and preserves pending rows/baselines on remote content drift", async () => {
      const renamedFile = createProjectFileFixture({
        id: testUuid("56000000", 93),
        filePath: "game/drift_dst.rpy",
        content: "label drift:\n    return",
        contentHash: "hash-drift",
      });
      await db.insert(projectFiles).values(renamedFile);
      // The per-file remote baseline still points at the ORIGINAL remote
      // path until the rename is pushed.
      await db
        .update(projectFiles)
        .set({
          remoteContentHash: "stored-remote-hash",
          remoteFilePath: "game/drift_src.rpy",
        })
        .where(eq(projectFiles.id, renamedFile.id));
      await insertPendingOp({
        projectId: testProjectId,
        projectFileId: renamedFile.id,
        operation: "RENAME",
        remoteBasePath: "game/drift_src.rpy",
        localPath: "game/drift_dst.rpy",
      });

      mockRemoteContent("changed on the remote!");

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "Drift push"
      );

      expect(result.status).toBe("FAILED");
      expect(result.errorMessage).toMatch(/remote file changed/);

      // Pending row and stored baseline preserved untouched
      const pendingRows = await db
        .select()
        .from(projectFilePendingOperations)
        .where(eq(projectFilePendingOperations.projectId, testProjectId));
      expect(pendingRows).toHaveLength(1);
      const [fileRow] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, renamedFile.id));
      expect(fileRow?.remoteContentHash).toBe("stored-remote-hash");
    });

    it("treats an expected source 404 as a conflict", async () => {
      const renamedFile = createProjectFileFixture({
        id: testUuid("56000000", 94),
        filePath: "game/missing_dst.rpy",
        content: "label missing:\n    return",
        contentHash: "hash-missing",
      });
      await db.insert(projectFiles).values(renamedFile);
      await insertPendingOp({
        projectId: testProjectId,
        projectFileId: renamedFile.id,
        operation: "RENAME",
        remoteBasePath: "game/missing_src.rpy",
        localPath: "game/missing_dst.rpy",
      });

      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockResolvedValue({
        content: null,
        lastCommitId: null,
        contentSha256: null,
        blobId: null,
      });

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "Missing push"
      );

      expect(result.status).toBe("FAILED");
      expect(result.errorMessage).toMatch(/expected source file not found/);

      const pendingRows = await db
        .select()
        .from(projectFilePendingOperations)
        .where(eq(projectFilePendingOperations.projectId, testProjectId));
      expect(pendingRows).toHaveLength(1);
    });

    it.each([
      {
        reason: "unrecorded commit",
        content: generateVariablesFile([{ key: "obsolete" }]),
        revision: "manual",
      },
      {
        reason: "missing generator header",
        content: "default obsolete = False\n",
        revision: testCommitId("previous-export"),
      },
      {
        reason: "tracked remote path",
        content: generateVariablesFile([{ key: "obsolete" }]),
        revision: testCommitId("previous-export"),
      },
    ])(
      "preserves pending source changes and reports a generated path conflict for $reason",
      async ({ reason, content, revision }) => {
        const generatedPath = "game/branchforge_variables.rpy";
        const pending = await insertPendingOp({
          projectId: testProjectId,
          projectFileId: testGitlabFileId,
          operation: "CREATE",
          localPath: testGitlabFile.filePath,
          remoteBasePath: testGitlabFile.filePath,
        });
        if (reason === "tracked remote path") {
          await db.insert(projectFiles).values({
            ...createProjectFileFixture({ filePath: "game/former_source.rpy" }),
            deletedAt: new Date(),
            remoteFilePath: generatedPath,
          });
        }
        await recordCompletedExport(testCommitId("previous-export"));
        mockRemoteFiles(
          (path) => (path === generatedPath ? content : null),
          () => revision
        );
        const commitSpy = vi.spyOn(gitlabFileService, "batchCommitFiles");

        const result = await exportToGitlab(
          testProjectId,
          testUserId,
          testBranch
        );
        expect(result).toMatchObject({
          status: "FAILED",
          errorMessage: expect.stringContaining(generatedPath),
        });
        expect(await getSyncOperation(result.id, testUserId)).toMatchObject({
          errorMessage: result.errorMessage,
        });
        expect(commitSpy).not.toHaveBeenCalled();
        const [saved] = await db
          .select()
          .from(projectFilePendingOperations)
          .where(eq(projectFilePendingOperations.id, pending.id));
        expect(saved).toMatchObject({ id: pending.id, attemptStartedAt: null });
      }
    );

    it("guards old-prefix cleanup in the atomic commit and preserves a pending delete after GitLab rejects it", async () => {
      const generatedPath = "game/branchforge_variables.rpy";
      const staleContent = generateVariablesFile([{ key: "obsolete" }]);
      const sourcePath = testGitlabFile.filePath;
      await recordCompletedExport(testCommitId("previous-export"));
      await db
        .update(projectFiles)
        .set({ deletedAt: new Date() })
        .where(eq(projectFiles.id, testGitlabFileId));
      const pending = await insertPendingOp({
        projectId: testProjectId,
        projectFileId: testGitlabFileId,
        operation: "DELETE",
        localPath: sourcePath,
        remoteBasePath: sourcePath,
      });

      let generatedRevision = testCommitId("previous-export");
      mockRemoteFiles(
        (path) => {
          if (path === generatedPath) return staleContent;
          return path === sourcePath ? testGitlabFile.content : null;
        },
        () => generatedRevision
      );
      vi.spyOn(gitlabIntegrationService, "getDecryptedToken").mockResolvedValue(
        "test-token"
      );
      const listingSpy = vi.spyOn(gitlabRepoService, "_listFilesWithAuth");
      vi.spyOn(gitlabFileService, "batchCommitFiles").mockRestore();
      const request = vi
        .spyOn(gitlabApiClient, "fetchWithTimeout")
        .mockImplementationOnce(async () => {
          generatedRevision = "concurrent-change";
          return new Response("upstream response must stay private", {
            status: 400,
          });
        });

      const push = () => exportToGitlab(testProjectId, testUserId, testBranch);
      const failed = await push();
      expect(failed).toMatchObject({
        status: "FAILED",
        errorMessage: `Conflict: remote file changed since the last sync: ${generatedPath}`,
      });
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.calls[0][0]).toContain(
        "/api/v4/projects/42/repository/commits"
      );
      expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toMatchObject({
        branch: testBranch,
        actions: [
          { action: "delete", file_path: sourcePath },
          {
            action: "update",
            file_path: generatedPath,
            content: generateVariablesFile([]),
            last_commit_id: testCommitId("previous-export"),
          },
        ],
      });
      const retry = await push();
      expect(retry).toMatchObject({
        status: "FAILED",
        errorMessage: expect.stringContaining(generatedPath),
      });
      expect(listingSpy).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledOnce();
      const [saved] = await db
        .select()
        .from(projectFilePendingOperations)
        .where(eq(projectFilePendingOperations.id, pending.id));
      expect(saved).toMatchObject({ id: pending.id, attemptStartedAt: null });
      const [tombstone] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(tombstone.deletedAt).not.toBeNull();

      generatedRevision = testCommitId("previous-export");
      request.mockResolvedValueOnce(
        Response.json({
          id: testCommitId("cleanup-commit"),
          parent_ids: [testCommitId("existing-sha")],
        })
      );
      expect(await push()).toMatchObject({
        status: "COMPLETED",
        commitId: testCommitId("cleanup-commit"),
      });
      expect(
        await db
          .select()
          .from(projectFilePendingOperations)
          .where(eq(projectFilePendingOperations.id, pending.id))
      ).toHaveLength(0);
    });

    it("reconciles the original mixed batch and preserves a later edit to the renamed file", async () => {
      const oldPath = "game/intro.rpy";
      const renamedPath = "game/Intro.rpy";
      const intermediate = renamedPath + ".branchforge-casing-move-tmp";
      const initial = 'label intro:\n    "Original"\n';
      const edited = 'label intro:\n    "Edit after dispatch"\n';
      const generatedPath = "game/branchforge_variables.rpy";
      await db
        .update(projectFiles)
        .set({
          filePath: oldPath,
          content: initial,
          contentHash: calculateContentHash(initial),
          remoteFilePath: oldPath,
          remoteContent: initial,
          remoteContentHash: calculateContentHash(initial),
          lastPushedContentHash: calculateContentHash(initial),
        })
        .where(eq(projectFiles.id, testGitlabFileId));
      await renameProjectFile(testGitlabFileId, testUserId, renamedPath);
      const conditioned = {
        ...testScene,
        title: "intro",
        labelName: "intro",
        conditions: { variables: { flag: { operator: "truthy" as const } } },
      };
      await db.insert(labelsTable).values(conditioned);
      const expectedInitial = patchRPYWithVariables(initial, [conditioned]);
      const expectedEdited = patchRPYWithVariables(edited, [conditioned]);
      expect(expectedInitial).not.toBe(initial);

      const removedFile = createProjectFileFixture({
        filePath: "game/removed.rpy",
        content: "label removed:\n    pass\n",
      });
      await db.insert(projectFiles).values({
        ...removedFile,
        deletedAt: new Date(),
      });
      await insertPendingOp({
        projectId: testProjectId,
        projectFileId: removedFile.id,
        operation: "DELETE",
        remoteBasePath: removedFile.filePath,
        localPath: removedFile.filePath,
      });

      const plainOriginal = 'label bonus:\n    "Original bonus"\n';
      const plainUpdate = 'label bonus:\n    "Changed bonus"\n';
      const plainFile = createProjectFileFixture({
        filePath: "game/bonus.rpy",
        content: plainUpdate,
        contentHash: calculateContentHash(plainUpdate),
      });
      await db.insert(projectFiles).values({
        ...plainFile,
        remoteContent: plainOriginal,
        remoteContentHash: calculateContentHash(plainOriginal),
        lastPushedContentHash: calculateContentHash(plainOriginal),
      });
      await db
        .insert(variables)
        .values({ projectId: testProjectId, key: "flag" });

      const base = new Map([
        [oldPath, initial],
        [plainFile.filePath, plainOriginal],
        [removedFile.filePath, removedFile.content],
      ]);
      const committed = new Map<string, string>();
      let head = testCommitId("base-revision");
      let dispatchedMessage = "";
      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockImplementation(
        async () => head
      );
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockImplementation(async (_p, _u, path, ref) => ({
        content:
          (ref === testCommitId("base-revision") ? base : committed).get(
            path
          ) ?? null,
        lastCommitId:
          ref === testCommitId("base-revision")
            ? path === oldPath
              ? "a".repeat(40)
              : ref
            : testCommitId("applied-revision"),
        contentSha256: null,
        blobId: null,
      }));
      vi.spyOn(gitlabRepoService, "getExportCommit").mockImplementation(
        async (_p, _u, _repo, revision) => {
          if (revision === testCommitId("later-revision")) {
            return {
              id: revision,
              message: "Unrelated change",
              parent_ids: [testCommitId("applied-revision")],
            };
          }
          expect(revision).toBe(testCommitId("applied-revision"));
          return {
            id: revision,
            message: dispatchedMessage,
            parent_ids: [testCommitId("base-revision")],
          };
        }
      );

      const commit = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockImplementationOnce(async (_p, _u, branch, message, actions) => {
          const [attempt] = await db.select().from(gitlabExportAttempts);
          expect(attempt).toMatchObject({
            branch,
            repositoryLinkId,
            baseRevision: testCommitId("base-revision"),
            message,
            snapshot: {
              version: 1,
              actions,
            },
          });
          expect(attempt?.dispatchedAt).not.toBeNull();
          expect(
            actions.map(({ action, filePath }) => [action, filePath])
          ).toEqual(
            expect.arrayContaining([
              ["move", intermediate],
              ["move", renamedPath],
              ["delete", removedFile.filePath],
              ["update", plainFile.filePath],
              ["create", generatedPath],
            ])
          );
          expect(actions).toHaveLength(5);
          const moves = actions.filter((action) => action.action === "move");
          expect(moves.map(({ filePath }) => filePath)).toEqual([
            intermediate,
            renamedPath,
          ]);
          expect(moves[0]).toMatchObject({
            content: expectedInitial,
            lastCommitId: "a".repeat(40),
          });
          expect(moves[1].lastCommitId).toBeUndefined();
          expect(moves[1].content).toBe(expectedInitial);
          expect(
            attempt.snapshot.files.find((file) => file.id === testGitlabFileId)
              ?.content
          ).toBe(expectedInitial);
          dispatchedMessage = message;
          for (const [path, content] of base) committed.set(path, content);
          for (const action of actions) {
            if (action.previousPath) committed.delete(action.previousPath);
            if (action.action === "delete") committed.delete(action.filePath);
            else committed.set(action.filePath, action.content!);
          }
          head = testCommitId("later-revision");
          throw new Error("Connection lost after GitLab accepted commit");
        })
        .mockResolvedValueOnce(testCommitId("next-revision"));

      const push = () => exportToGitlab(testProjectId, testUserId, testBranch);
      const interrupted = await push();
      expect(interrupted).toMatchObject({ status: "FAILED" });
      expect(await db.select().from(gitlabExportAttempts)).toHaveLength(1);
      await db
        .update(projectFiles)
        .set({
          content: edited,
          contentHash: calculateContentHash(edited),
        })
        .where(eq(projectFiles.id, testGitlabFileId));

      expect(await push()).toMatchObject({
        status: "COMPLETED",
        commitId: testCommitId("next-revision"),
      });
      expect(commit.mock.calls[1][4]).toEqual([
        {
          action: "update",
          filePath: renamedPath,
          content: expectedEdited,
          lastCommitId: testCommitId("applied-revision"),
        },
      ]);
      expect(await getSyncOperation(interrupted.id, testUserId)).toMatchObject({
        status: "COMPLETED",
        commitId: testCommitId("applied-revision"),
      });
      expect(await db.select().from(gitlabExportAttempts)).toHaveLength(0);
      expect(await db.select().from(projectFilePendingOperations)).toHaveLength(
        0
      );
      expect(
        await db
          .select()
          .from(projectFiles)
          .where(eq(projectFiles.id, removedFile.id))
      ).toHaveLength(0);
      const [savedPlain] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, plainFile.id));
      expect(savedPlain).toMatchObject({
        remoteRevision: testCommitId("applied-revision"),
        remoteContent: plainUpdate,
        lastPushedContentHash: calculateContentHash(plainUpdate),
      });
    });

    it("requires commit identity for generated-only recovery and preserves the attempt on verification failure", async () => {
      const generatedPath = "game/branchforge_variables.rpy";
      const [variable] = await db
        .insert(variables)
        .values({ projectId: testProjectId, key: "flag" })
        .returning();
      let head = testCommitId("base-revision");
      let message = "";
      let contents: string | null = null;
      const push = () => exportToGitlab(testProjectId, testUserId, testBranch);
      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockImplementation(
        async () => head
      );
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockImplementation(async (_p, _u, path, ref) => ({
        content:
          ref !== testCommitId("base-revision") && path === generatedPath
            ? contents
            : null,
        lastCommitId: testCommitId(
          ref.startsWith("tail-") ? testCommitId("generated-commit") : ref
        ),
        contentSha256: null,
        blobId: null,
      }));
      const readCommit = vi.spyOn(gitlabRepoService, "getExportCommit");
      const commit = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockImplementationOnce(
          async (_p, _u, _branch, dispatchedMessage, actions) => {
            const concurrent = await push();
            expect(concurrent).toMatchObject({ status: "FAILED" });
            message = dispatchedMessage;
            contents = actions[0].content!;
            head = testCommitId("generated-commit");
            return null;
          }
        )
        .mockResolvedValueOnce(testCommitId("cleanup-commit"));

      const interrupted = await push();
      expect(interrupted.status).toBe("FAILED");
      await deleteVariable(variable.id, testUserId);
      readCommit.mockRejectedValueOnce(
        new Error("GitLab temporarily unavailable")
      );
      expect(await push()).toMatchObject({ status: "FAILED" });
      readCommit.mockResolvedValueOnce({
        id: head,
        message: "Manually copied file",
        parent_ids: [testCommitId("base-revision")],
      });
      expect(await push()).toMatchObject({ status: "FAILED" });
      expect(commit).toHaveBeenCalledOnce();
      expect(await db.select().from(gitlabExportAttempts)).toHaveLength(1);

      head = "tail-45";
      readCommit.mockImplementation(async (_p, _u, _repo, revision) => {
        if (revision === testCommitId("generated-commit")) {
          return {
            id: revision,
            message,
            parent_ids: [testCommitId("base-revision")],
          };
        }
        const ordinal = Number(revision.slice("tail-".length));
        return {
          id: revision,
          message: "Another commit",
          parent_ids: [
            ordinal > 1
              ? `tail-${ordinal - 1}`
              : testCommitId("generated-commit"),
          ],
        };
      });
      const beforeLongSearch = readCommit.mock.calls.length;
      expect(await push()).toMatchObject({
        status: "FAILED",
        errorMessage: expect.stringContaining("still in progress"),
      });
      expect(readCommit.mock.calls.length - beforeLongSearch).toBe(40);
      const [checkpoint] = await db.select().from(gitlabExportAttempts);
      expect(checkpoint.verification).toMatchObject({
        head: "tail-45",
        next: "tail-5",
      });
      expect(await push()).toMatchObject({
        status: "COMPLETED",
        commitId: testCommitId("cleanup-commit"),
      });
      expect(commit.mock.calls[1][4]).toEqual([
        {
          action: "update",
          filePath: generatedPath,
          content: generateVariablesFile([]),
          lastCommitId: testCommitId("generated-commit"),
        },
      ]);
      expect(await getSyncOperation(interrupted.id, testUserId)).toMatchObject({
        status: "COMPLETED",
        commitId: testCommitId("generated-commit"),
      });
    });

    it("returns the completed original attempt when concurrent retries verify the same commit", async () => {
      const generatedPath = "game/branchforge_variables.rpy";
      await db
        .insert(variables)
        .values({ projectId: testProjectId, key: "overlap" });
      let head = testCommitId("base-revision");
      let message = "";
      let contents: string | null = null;
      const push = () => exportToGitlab(testProjectId, testUserId, testBranch);
      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockImplementation(
        async () => head
      );
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockImplementation(async (_p, _u, path, ref) => ({
        content:
          ref === testCommitId("applied-revision") && path === generatedPath
            ? contents
            : null,
        lastCommitId: testCommitId(ref),
        contentSha256: null,
        blobId: null,
      }));
      const commit = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockImplementationOnce(
          async (_p, _u, _branch, dispatchedMessage, actions) => {
            message = dispatchedMessage;
            contents = actions[0].content!;
            head = testCommitId("applied-revision");
            return null;
          }
        );

      const original = await push();
      let startConcurrent = true;
      vi.spyOn(gitlabRepoService, "getExportCommit").mockImplementation(
        async (_p, _u, _repo, id) => {
          if (startConcurrent) {
            startConcurrent = false;
            expect(await push()).toMatchObject({
              status: "COMPLETED",
              commitId: testCommitId("applied-revision"),
            });
          }
          return {
            id,
            message,
            parent_ids: [testCommitId("base-revision")],
          };
        }
      );

      expect(await push()).toMatchObject({
        id: original.id,
        status: "COMPLETED",
        commitId: testCommitId("applied-revision"),
      });
      expect(commit).toHaveBeenCalledOnce();
      const operations = await db
        .select()
        .from(gitlabSyncOperations)
        .where(eq(gitlabSyncOperations.projectId, testProjectId));
      expect(operations).toHaveLength(3);
      expect(operations.every(({ status }) => status === "COMPLETED")).toBe(
        true
      );
    });

    it("replans safely after GitLab definitively rejects the batch", async () => {
      await db
        .insert(variables)
        .values({ projectId: testProjectId, key: "flag" });
      mockRemoteFiles(() => null);
      const commit = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockRejectedValueOnce(
          new gitlabFileService.GitLabCommitRejectedError(400, "Rejected")
        )
        .mockResolvedValueOnce("created");
      const push = () => exportToGitlab(testProjectId, testUserId, testBranch);
      expect(await push()).toMatchObject({ status: "FAILED" });
      expect(await db.select().from(gitlabExportAttempts)).toHaveLength(0);
      expect(await push()).toMatchObject({
        status: "COMPLETED",
        commitId: "created",
      });
      expect(commit.mock.calls[0][4]).toEqual(commit.mock.calls[1][4]);
      expect(commit.mock.calls[0][3]).not.toBe(commit.mock.calls[1][3]);
    });

    it("rebases a newer pending rename onto the confirmed move without undoing it", async () => {
      const sourcePath = testGitlabFile.filePath;
      const destination = "game/moved.rpy";
      const newerDestination = "game/newer_move.rpy";
      await renameProjectFile(testGitlabFileId, testUserId, destination);
      let remotePath = sourcePath;
      mockRemoteFiles((path) =>
        path === remotePath ? testGitlabFile.content : null
      );

      const commit = vi
        .spyOn(gitlabFileService, "batchCommitFiles")
        .mockImplementationOnce(async () => {
          await expect(
            reverseOneOperation(testGitlabFileId, testUserId)
          ).rejects.toThrow("Retry the previous GitLab push");
          await expect(
            discardAllOperations(testProjectId, testUserId)
          ).rejects.toThrow("Retry the previous GitLab push");
          await expect(
            importFromGitlab(
              testProjectId,
              testUserId,
              testBranch,
              "keep_local"
            )
          ).rejects.toMatchObject({
            userMessage:
              "Retry the previous GitLab push before pulling changes into this project.",
          });
          await renameProjectFile(
            testGitlabFileId,
            testUserId,
            newerDestination
          );
          remotePath = destination;
          return "confirmed-move";
        })
        .mockResolvedValueOnce("newer-move");

      const push = () => exportToGitlab(testProjectId, testUserId, testBranch);
      expect(await push()).toMatchObject({
        status: "COMPLETED",
        commitId: "confirmed-move",
      });
      expect(await db.select().from(gitlabExportAttempts)).toHaveLength(0);
      const [saved] = await db
        .select()
        .from(projectFilePendingOperations)
        .where(
          eq(projectFilePendingOperations.projectFileId, testGitlabFileId)
        );
      expect(saved).toMatchObject({
        operation: "RENAME",
        remoteBasePath: destination,
        localPath: newerDestination,
      });
      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file).toMatchObject({
        filePath: newerDestination,
        remoteFilePath: destination,
      });
      expect(await push()).toMatchObject({
        status: "COMPLETED",
        commitId: "newer-move",
      });
      expect(commit.mock.calls[1][4]).toEqual([
        {
          action: "move",
          filePath: newerDestination,
          previousPath: destination,
          lastCommitId: testCommitId("remote-rev-1"),
          content: testGitlabFile.content,
        },
      ]);
    });

    it.each([
      {
        scenario: "mismatched parent bytes",
        longHistory: false,
        hint: "could not verify",
      },
      {
        scenario: "long first-parent history",
        longHistory: true,
        hint: "still in progress",
      },
    ])(
      "retains a 201 receipt with $scenario",
      async ({ longHistory, hint }) => {
        const filePath = testGitlabFile.filePath;
        const original = testGitlabFile.content;
        const desired = original + "\n# local edit";
        await db
          .update(projectFiles)
          .set({
            content: desired,
            contentHash: calculateContentHash(desired),
            remoteContent: original,
            remoteContentHash: calculateContentHash(original),
            lastPushedContentHash: calculateContentHash(original),
          })
          .where(eq(projectFiles.id, testGitlabFileId));
        let head = testCommitId("existing-sha");
        vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockImplementation(
          async () => head
        );
        vi.spyOn(
          gitlabRepoService,
          "getFileContentWithMetadata"
        ).mockImplementation(async (_p, _u, path, ref) => ({
          content:
            path !== filePath
              ? null
              : ref === "changed-parent"
                ? "# Changed upstream"
                : ref === testCommitId("new-commit")
                  ? desired
                  : original,
          lastCommitId: testCommitId(ref),
          contentSha256: null,
          blobId: null,
        }));
        vi.spyOn(gitlabRepoService, "getExportCommit").mockImplementation(
          async (_p, _u, _repo, id) => {
            const parent = id.startsWith("tail-")
              ? `tail-${Number(id.slice(5)) - 1}`
              : id === testCommitId("new-commit")
                ? "changed-parent"
                : testCommitId("existing-sha");
            return { id, message: "", parent_ids: [parent] };
          }
        );
        vi.spyOn(
          gitlabIntegrationService,
          "getDecryptedToken"
        ).mockResolvedValue("test-token");
        vi.spyOn(gitlabFileService, "batchCommitFiles").mockRestore();
        const request = vi
          .spyOn(gitlabApiClient, "fetchWithTimeout")
          .mockImplementationOnce(async () => {
            head = longHistory ? "tail-45" : testCommitId("new-commit");
            return Response.json(
              {
                id: testCommitId("new-commit"),
                parent_ids: ["changed-parent"],
              },
              { status: 201 }
            );
          });

        const result = await exportToGitlab(
          testProjectId,
          testUserId,
          testBranch
        );
        expect(result).toMatchObject({
          status: "FAILED",
          errorMessage: expect.stringContaining(hint),
        });
        expect(request).toHaveBeenCalledOnce();
        const [attempt] = await db.select().from(gitlabExportAttempts);
        expect(attempt.commitId).toBe(testCommitId("new-commit"));
        if (longHistory) {
          expect(attempt.verification).toMatchObject({
            head: "tail-45",
            next: "tail-5",
            receipt: testCommitId("new-commit"),
          });
        }
        const [file] = await db
          .select()
          .from(projectFiles)
          .where(eq(projectFiles.id, testGitlabFileId));
        expect(file).toMatchObject({
          content: desired,
          remoteContent: original,
        });
      }
    );

    it("preserves legacy attempt markers that cannot be verified as a complete batch", async () => {
      const pending = await insertPendingOp({
        projectId: testProjectId,
        projectFileId: testGitlabFileId,
        operation: "RENAME",
        remoteBasePath: "game/legacy.rpy",
        localPath: testGitlabFile.filePath,
        attemptBranch: testBranch,
        attemptStartedAt: new Date(),
      });
      const commit = vi.spyOn(gitlabFileService, "batchCommitFiles");
      expect(
        await exportToGitlab(testProjectId, testUserId, testBranch)
      ).toMatchObject({
        status: "FAILED",
        errorMessage: expect.stringContaining("could not verify"),
      });
      expect(commit).not.toHaveBeenCalled();
      const [saved] = await db
        .select()
        .from(projectFilePendingOperations)
        .where(eq(projectFilePendingOperations.id, pending.id));
      expect(saved.attemptStartedAt).not.toBeNull();
    });

    it("deletes only planned pending ops and preserves concurrent ops (H2)", async () => {
      const createdFile = createProjectFileFixture({
        id: testUuid("56000000", 96),
        filePath: "game/planned_create.rpy",
        content: 'label planned:\n    "New"\n    return',
        contentHash: "hash-planned",
      });
      await db.insert(projectFiles).values(createdFile);

      const concurrentFile = createProjectFileFixture({
        id: testUuid("56000000", 97),
        filePath: "game/concurrent_create.rpy",
        content: 'label concurrent:\n    "Later"\n    return',
        contentHash: "hash-concurrent",
      });
      await db.insert(projectFiles).values(concurrentFile);

      const plannedOp = await insertPendingOp({
        projectId: testProjectId,
        projectFileId: createdFile.id,
        operation: "CREATE",
        remoteBasePath: "game/planned_create.rpy",
        localPath: "game/planned_create.rpy",
      });

      let concurrentOpId: string | null = null;
      vi.spyOn(gitlabFileService, "batchCommitFiles").mockImplementation(
        async () => {
          const concurrentOp = await insertPendingOp({
            projectId: testProjectId,
            projectFileId: concurrentFile.id,
            operation: "CREATE",
            remoteBasePath: "game/concurrent_create.rpy",
            localPath: "game/concurrent_create.rpy",
          });
          concurrentOpId = concurrentOp.id;
          return testCommitId("commit-h2-scoped");
        }
      );

      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockResolvedValue({
        content: null,
        lastCommitId: null,
        contentSha256: null,
        blobId: null,
      });

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "Scoped finalize"
      );

      expect(result.status).toBe("COMPLETED");
      expect(concurrentOpId).not.toBeNull();

      const pendingRows = await db
        .select()
        .from(projectFilePendingOperations)
        .where(eq(projectFilePendingOperations.projectId, testProjectId));
      expect(pendingRows).toHaveLength(1);
      expect(pendingRows[0]?.id).toBe(concurrentOpId);
      expect(pendingRows[0]?.id).not.toBe(plannedOp.id);
      expect(pendingRows[0]?.attemptStartedAt).toBeNull();
    });

    it("marks attempt metadata only on planned pending ops (H2)", async () => {
      const plannedFile = createProjectFileFixture({
        id: testUuid("56000000", 98),
        filePath: "game/mark_planned.rpy",
        content: "label planned:\n    return",
        contentHash: "hash-mark-planned",
      });
      await db.insert(projectFiles).values(plannedFile);

      const skippedFile = {
        ...createProjectFileFixture({
          id: testUuid("56000000", 99),
          filePath: "game/mark_skipped.rpy",
          content: "label skipped:\n    return",
          contentHash: "hash-mark-skipped",
        }),
        // Not tombstoned: DELETE op is skipped by the planner.
        deletedAt: null,
      };
      await db.insert(projectFiles).values(skippedFile);

      const plannedOp = await insertPendingOp({
        projectId: testProjectId,
        projectFileId: plannedFile.id,
        operation: "CREATE",
        remoteBasePath: "game/mark_planned.rpy",
        localPath: "game/mark_planned.rpy",
      });
      const skippedOp = await insertPendingOp({
        projectId: testProjectId,
        projectFileId: skippedFile.id,
        operation: "DELETE",
        remoteBasePath: "game/mark_skipped.rpy",
        localPath: "game/mark_skipped.rpy",
      });

      vi.spyOn(gitlabFileService, "batchCommitFiles").mockImplementation(
        async () => {
          const [plannedRow] = await db
            .select()
            .from(projectFilePendingOperations)
            .where(eq(projectFilePendingOperations.id, plannedOp.id));
          const [skippedRow] = await db
            .select()
            .from(projectFilePendingOperations)
            .where(eq(projectFilePendingOperations.id, skippedOp.id));
          const [attempt] = await db
            .select()
            .from(gitlabExportAttempts)
            .where(eq(gitlabExportAttempts.projectId, testProjectId));
          expect(attempt?.dispatchedAt).not.toBeNull();
          expect(attempt?.branch).toBe(testBranch);
          expect(
            attempt?.snapshot.files.map((file) => file.pending?.id)
          ).toEqual([plannedOp.id]);
          expect(plannedRow?.attemptStartedAt).toBeNull();
          expect(skippedRow?.attemptStartedAt).toBeNull();
          return testCommitId("commit-h2-mark");
        }
      );
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockResolvedValue({
        content: null,
        lastCommitId: null,
        contentSha256: null,
        blobId: null,
      });

      const result = await exportToGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "Mark planned only"
      );

      expect(result.status).toBe("COMPLETED");

      const pendingRows = await db
        .select()
        .from(projectFilePendingOperations)
        .where(eq(projectFilePendingOperations.projectId, testProjectId));
      expect(pendingRows).toHaveLength(1);
      expect(pendingRows[0]?.id).toBe(skippedOp.id);
    });
  });

  describe("fresh GitLab project import", () => {
    const branch = "chapter-two";
    const snapshot = testCommitId("existing-sha");
    const variablePath = "game/branchforge_variables.rpy";
    const statPath = "game/branchforge_stats.rpy";
    const characterPath = "game/branchforge_definitions.rpy";
    const scriptPath = "game/script.rpy";
    const script = 'label start:\n    if met_sylvie:\n        s "Hello"\n';
    const definition =
      'define s = Character(\n    "Sylvie", what_color="#aabbcc", who_color="#9ab",\n) # retain style';

    function importRemote(remote: Map<string, string>) {
      vi.spyOn(gitlabRepoService, "getGitlabProject").mockResolvedValue({
        id: 42,
        name: "repo",
        path_with_namespace: "test/repo",
      });
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockImplementation(
        async (_projectId, ref) => {
          expect(ref).toBe(snapshot);
          return [...remote.keys()].map((path) => ({
            name: path.split("/").pop()!,
            path,
          }));
        }
      );
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockImplementation(async (_projectId, _userId, path, ref) => {
        expect(ref).toBe(snapshot);
        return {
          content: remote.get(path) ?? null,
          lastCommitId: testCommitId("fresh-remote"),
          contentSha256: null,
          blobId: null,
        };
      });
      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockImplementation(
        parseRealRPY
      );
      return gitlabService.importProjectFromGitLab(testUserId, {
        projectName: "Fresh project",
        gitlabProjectId: 42,
        branch,
        conflictResolution: "branchforge_wins",
      });
    }

    async function zipSources(
      projectId: string
    ): Promise<Record<string, string>> {
      const result = await generateExport(projectId, testUserId);
      const { content } = await getExportForDownload(
        result.id,
        projectId,
        testUserId
      );
      return JSON.parse(content);
    }

    it("recovers declarations from a real push, keeps them out of the tree and exports them to ZIP", async () => {
      await setupExportRepository();
      await db
        .update(projectFiles)
        .set({
          content: script,
          contentHash: calculateContentHash(script),
          lastPushedContentHash: calculateContentHash(script),
        })
        .where(eq(projectFiles.id, testGitlabFileId));
      await db.insert(variables).values({
        projectId: testProjectId,
        key: "met_sylvie",
        authoredDefault: true,
        category: "Story",
      });
      await db.insert(stats).values({
        projectId: testProjectId,
        key: "trust",
        name: "Trust",
        authoredDefault: "-1.25",
      });
      await db.insert(characters).values({
        ...testCharacter,
        name: "Sylvie",
        displayName: "Sylvie",
        color: "#99aabb",
        sourceDefinition: {
          declaration: definition,
          name: "Sylvie",
          nameType: "literal",
          color: "#99aabb",
        },
      });
      const remote = new Map([[scriptPath, script]]);
      mockRemoteFiles((path) => remote.get(path) ?? null);
      vi.spyOn(gitlabFileService, "batchCommitFiles").mockImplementation(
        async (_projectId, _userId, _branch, _message, actions) => {
          for (const action of actions)
            remote.set(action.filePath, action.content!);
          return testCommitId("fresh-export");
        }
      );
      expect(
        await exportToGitlab(testProjectId, testUserId, testBranch)
      ).toMatchObject({
        status: "COMPLETED",
      });
      expect(remote.get(variablePath)).toContain("default met_sylvie = True");
      expect(remote.get(statPath)).toContain("default trust = -1.25");
      expect(remote.get(characterPath)).toContain(definition);
      await gitlabRepoService.unlinkRepository(testProjectId, testUserId);

      const { project, operation } = await importRemote(remote);
      expect(gitlabRepoService.getBranchCommitSha).toHaveBeenCalledWith(
        project.id,
        testUserId,
        branch
      );
      expect(operation).toMatchObject({ status: "COMPLETED", branch });
      const [files, scenes, variableRows, statRows, characterRows] =
        await Promise.all([
          db
            .select()
            .from(projectFiles)
            .where(eq(projectFiles.projectId, project.id)),
          db
            .select()
            .from(labelsTable)
            .where(eq(labelsTable.projectId, project.id)),
          db
            .select()
            .from(variables)
            .where(eq(variables.projectId, project.id)),
          db.select().from(stats).where(eq(stats.projectId, project.id)),
          db
            .select()
            .from(characters)
            .where(eq(characters.projectId, project.id)),
        ]);
      expect(files.map((file) => file.filePath)).toEqual([scriptPath]);
      expect(scenes.map((scene) => scene.labelName)).toEqual(["start"]);
      expect(variableRows).toMatchObject([
        { key: "met_sylvie", authoredDefault: true },
      ]);
      expect(statRows).toMatchObject([
        { key: "trust", authoredDefault: "-1.25" },
      ]);
      expect(characterRows).toMatchObject([
        { renpyTag: "s", sourceDefinition: { declaration: definition } },
      ]);
      const lines = await db
        .select()
        .from(labelLines)
        .where(eq(labelLines.labelId, scenes[0].id));
      expect(lines).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ speakerId: characterRows[0].id }),
        ])
      );

      const zip = await zipSources(project.id);
      expect(zip[variablePath]).toContain("default met_sylvie = True");
      expect(zip[statPath]).toContain("default trust = -1.25");
      expect(zip[characterPath]).toContain(definition);
    });

    it("keeps equivalent protected declarations in source and deduplicates ordinary managed declarations", async () => {
      const owned =
        "default trust = 01.50\ndefine s = Character('Sylvie', who_color='#99aabb', what_color = '#aabbcc')\n";
      const { project, operation } = await importRemote(
        new Map([
          [scriptPath, "default met_sylvie = True # authored\n" + script],
          ["game/screens.rpy", owned],
          [
            variablePath,
            "default met_sylvie = True\ndefault met_sylvie = True",
          ],
          [statPath, "default trust = 1.5"],
          [characterPath, definition],
        ])
      );
      expect(operation.status).toBe("COMPLETED");
      const zip = await zipSources(project.id);
      expect(zip["game/screens.rpy"]).toBe(owned);
      expect(zip[scriptPath]).not.toContain("default met_sylvie");
      expect(
        zip[variablePath].match(/default met_sylvie = True/g)
      ).toHaveLength(1);
      expect(zip[statPath]).toBeUndefined();
      expect(zip[characterPath]).toBeUndefined();
      expect(
        await db.select().from(stats).where(eq(stats.projectId, project.id))
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(characters)
          .where(eq(characters.projectId, project.id))
      ).toEqual([]);
    });

    it.each([
      [
        "default met_sylvie = False\n" + script,
        variablePath,
        "# Variables\ndefault met_sylvie = True",
        /"game\/branchforge_variables.rpy" line 2 and "game\/script.rpy" line 1/,
      ],
      [
        script,
        variablePath,
        "default met_sylvie = True\ndefault met_sylvie = False",
        /line 1 and "game\/branchforge_variables.rpy" line 2/,
      ],
      [
        script,
        characterPath,
        definition + "\nlabel unexpected:\n    pass",
        /"game\/branchforge_definitions.rpy" line 4/,
      ],
      [
        script,
        characterPath,
        "define narrator = Character(None)",
        /Excluded Ren’Py character.*line 1/,
      ],
      [
        "default trust = 1\n" + script,
        statPath,
        "default trust = 1.0",
        /"game\/branchforge_stats.rpy" line 1 and "game\/script.rpy" line 1/,
      ],
    ])(
      "rejects ambiguous files without keeping a partial project (%#)",
      async (ordinary, generatedPath, generated, diagnostic) => {
        const remote = new Map([
          [scriptPath, ordinary],
          [generatedPath, generated],
        ]);
        await expect(importRemote(remote)).rejects.toThrow(diagnostic);
        expect(
          await db
            .select()
            .from(projects)
            .where(eq(projects.userId, testUserId))
        ).toMatchObject([{ id: testProjectId }]);
        expect(remote.get(generatedPath)).toBe(generated);
      }
    );

    it.each([
      new Map([[scriptPath, " \n\t"]]),
      new Map([
        [scriptPath, "\uFEFF# Script placeholder\r\n  # More notes\r\n"],
      ]),
      new Map([[variablePath, "# Generated header only\n"]]),
      new Map([
        [scriptPath, ""],
        [variablePath, " \n\t"],
      ]),
      new Map<string, string>(),
    ])(
      "reports a safe diagnostic and releases the repository for empty imports (%#)",
      async (remote) => {
        await expect(importRemote(remote)).rejects.toThrow(
          GitLabEmptyImportError
        );
        remote.set(scriptPath, script);
        const { operation } = await importRemote(remote);
        expect(operation.status).toBe("COMPLETED");
      }
    );

    it("fails without reading files if the branch cannot be pinned", async () => {
      vi.mocked(gitlabRepoService.getBranchCommitSha).mockRejectedValueOnce(
        new Error("Could not resolve branch")
      );
      await expect(
        importRemote(new Map([[scriptPath, script]]))
      ).rejects.toThrow("Import failed.");
      expect(gitlabRepoService.listRpyFiles).not.toHaveBeenCalled();
      expect(
        gitlabRepoService.getFileContentWithMetadata
      ).not.toHaveBeenCalled();
    });

    it("preserves ordinary comments when generated declarations make the import valid", async () => {
      const content = "# Notes for the next chapter\n";
      const { project, operation } = await importRemote(
        new Map([
          [scriptPath, content],
          [variablePath, "default met_sylvie = True"],
        ])
      );
      expect(operation.status).toBe("COMPLETED");
      expect(
        await db
          .select()
          .from(projectFiles)
          .where(eq(projectFiles.projectId, project.id))
      ).toMatchObject([{ filePath: scriptPath, content }]);
    });

    it("imports and exports a branch containing only generated declarations", async () => {
      const { project, operation } = await importRemote(
        new Map([
          [variablePath, "default met_sylvie = True"],
          [statPath, "default trust = -1.25"],
          [characterPath, definition],
        ])
      );
      expect(operation.status).toBe("COMPLETED");
      expect(
        await db
          .select()
          .from(projectFiles)
          .where(eq(projectFiles.projectId, project.id))
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(variables)
          .where(eq(variables.projectId, project.id))
      ).toMatchObject([{ key: "met_sylvie", authoredDefault: true }]);
      const zip = await zipSources(project.id);
      expect(Object.keys(zip).sort()).toEqual(
        [characterPath, statPath, variablePath].sort()
      );
      expect(zip[variablePath]).toContain("default met_sylvie = True");
      expect(zip[statPath]).toContain("default trust = -1.25");
      expect(zip[characterPath]).toContain(definition);
    });
  });

  describe("importFromGitlab", () => {
    it("ignores older generated files across pulls and after deleting the last managed variable", async () => {
      const scriptPath = testGitlabFile.filePath;
      const remote = new Map([
        [scriptPath, testGitlabFile.content],
        ["game/branchforge_variables.rpy", "default unused = False"],
        ["game/branchforge_stats.rpy", "default trust = 0"],
        ["game/branchforge_definitions.rpy", 'define s = Character("Older")'],
        ["game/BranchForge_variables.rpy", "default unused = False"],
      ]);
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue(
        [...remote.keys()].map((path) => ({
          name: path.split("/").pop()!,
          path,
        }))
      );
      const fetchFile = mockRemoteFiles((path) => remote.get(path) ?? null);
      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockImplementation(
        parseRealRPY
      );
      const [variable] = await db
        .insert(variables)
        .values({
          projectId: testProjectId,
          key: "unused",
          authoredDefault: true,
          description: "Local metadata",
        })
        .returning();
      const [stat] = await db
        .insert(stats)
        .values({
          projectId: testProjectId,
          key: "trust",
          authoredDefault: "5",
          name: "Local stat",
        })
        .returning();
      const [character] = await db
        .insert(characters)
        .values({
          ...testCharacter,
          name: "Local name",
          notes: "Local notes",
        })
        .returning();
      const pull = () =>
        importFromGitlab(testProjectId, testUserId, testBranch, "gitlab_wins");
      expect(await pull()).toMatchObject({ status: "COMPLETED" });
      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      const edited = file.content + "\n# pending local edit";
      await updateFileContent(file.id, testUserId, edited, file.contentHash);
      for (let i = 0; i < 2; i++) {
        expect(await pull()).toMatchObject({ status: "COMPLETED" });
      }
      expect(
        await db
          .select()
          .from(variables)
          .where(eq(variables.projectId, testProjectId))
      ).toEqual([variable]);
      expect(
        await db.select().from(stats).where(eq(stats.projectId, testProjectId))
      ).toEqual([stat]);
      expect(
        await db
          .select()
          .from(characters)
          .where(eq(characters.projectId, testProjectId))
      ).toEqual([character]);
      await deleteVariable(variable.id, testUserId);
      expect(await pull()).toMatchObject({ status: "COMPLETED" });
      expect(
        await db
          .select()
          .from(variables)
          .where(eq(variables.projectId, testProjectId))
      ).toEqual([]);
      expect(
        await db
          .select()
          .from(projectFiles)
          .where(eq(projectFiles.projectId, testProjectId))
      ).toMatchObject([{ filePath: scriptPath, content: edited }]);
      expect(fetchFile.mock.calls.map((call) => call[2])).toEqual(
        Array(4).fill(scriptPath)
      );
    });

    it.each(["branchforge_wins", "gitlab_wins", "manual_review"] as const)(
      "keeps a default-only Script Mode save on an unchanged remote under %s",
      async (policy) => {
        const remote = `default starting_points = 120\n${testGitlabFile.content}`;
        vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
          { name: "script.rpy", path: testGitlabFile.filePath },
        ]);
        vi.spyOn(
          gitlabRepoService,
          "getFileContentWithMetadata"
        ).mockResolvedValue({
          content: remote,
          lastCommitId: testCommitId("unchanged"),
          contentSha256: null,
          blobId: null,
        });
        vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockImplementation(
          parseRealRPY
        );
        const pull = () =>
          importFromGitlab(testProjectId, testUserId, testBranch, policy);
        expect(await pull()).toMatchObject({ status: "COMPLETED" });
        const [file] = await db
          .select()
          .from(projectFiles)
          .where(eq(projectFiles.id, testGitlabFileId));
        const edited = `default starting_points = 121\n${file.content}`;
        const saved = await updateFileContent(
          file.id,
          testUserId,
          edited,
          file.contentHash
        );
        expect(saved.contentHash).not.toBe(file.lastPushedContentHash);
        expect(await pull()).toMatchObject({
          status: "COMPLETED",
          conflictCount: 0,
        });
        const preview = await getExportPreview(testProjectId, testUserId);
        expect(
          preview.files.find((item) => item.kind === "stats")?.content
        ).toContain("default starting_points = 121\n");
      }
    );

    it("round-trips authored defaults and applies only accepted remote values", async () => {
      await setupExportRepository();
      const declarations = [
        "default both_mode = True",
        "default other_mode = False",
        "default text_speed = 0.5",
        "default route_offset = -3",
        "default starting_points = 120",
        "default ordinary = 42",
        "default whole_float = 1.0",
        "default padded_float = 00.50",
      ];
      const sourceOnly =
        "default expression = 1e2\ndefault chapter = -01\ndefault persistent.visited = True";
      const protectedSource = "default protected_flag = True";
      const path = testGitlabFile.filePath;
      const remote = new Map([
        [
          path,
          [...declarations, sourceOnly, testGitlabFile.content].join("\n"),
        ],
        ["game/screens.rpy", protectedSource],
      ]);
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockImplementation(async () =>
        [...remote.keys()].map((filePath) => ({
          name: filePath.split("/").pop()!,
          path: filePath,
        }))
      );
      const revisions = new Map<string, string>();
      mockRemoteFiles(
        (path) => remote.get(path) ?? null,
        (path) => revisions.get(path) ?? testCommitId("defaults-remote-rev")
      );
      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockImplementation(
        parseRealRPY
      );
      vi.spyOn(gitlabFileService, "batchCommitFiles").mockImplementation(
        async (_projectId, _userId, _branch, _message, actions) => {
          for (const action of actions) {
            if (action.content !== undefined) {
              remote.set(action.filePath, action.content);
              revisions.set(action.filePath, testCommitId("defaults-push"));
            }
          }
          return testCommitId("defaults-push");
        }
      );
      await db.insert(stats).values({
        projectId: testProjectId,
        key: "expression",
        name: "Expression",
      });
      await db
        .insert(variables)
        .values({ projectId: testProjectId, key: "protected_flag" });

      const pull = (policy: ConflictResolution) =>
        importFromGitlab(testProjectId, testUserId, testBranch, policy);
      const assertPush = async () => {
        const preview = await getExportPreview(testProjectId, testUserId);
        expect(
          await exportToGitlab(testProjectId, testUserId, testBranch)
        ).toMatchObject({
          status: "COMPLETED",
        });
        const lines = [...remote.values()].flatMap((source) =>
          source.split("\n")
        );
        for (const declaration of [
          ...declarations,
          ...sourceOnly.split("\n"),
          protectedSource,
        ]) {
          const key = declaration.split(" = ")[0];
          expect(lines.filter((line) => line.startsWith(`${key} = `))).toEqual([
            declaration,
          ]);
        }
        for (const entry of preview.files.filter(
          (item) => item.kind !== "definitions"
        )) {
          expect(remote.get(`game/${entry.fileName}`)).toBe(entry.content);
        }
        expect(remote.get(path)).toContain(sourceOnly);
        expect(remote.get("game/screens.rpy")).toBe(protectedSource);
      };
      expect(await pull("gitlab_wins")).toMatchObject({ status: "COMPLETED" });
      await assertPush();

      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      const saved = await updateFileContent(
        file.id,
        testUserId,
        file.content.replace('"Content"', '"Edited dialogue"'),
        file.contentHash
      );
      expect(saved.generatedFilesChanged).toBe(false);
      await assertPush();
      expect(remote.get(path)).toContain('"Edited dialogue"');

      const [pushedFile] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      await updateFileContent(
        file.id,
        testUserId,
        pushedFile.content.replace('"Edited dialogue"', '"Unpushed edit"'),
        pushedFile.contentHash
      );
      const remoteEdit = `default both_mode = False\ndefault starting_points = 121\n${remote.get(path)}`;
      remote.set(path, remoteEdit);
      expect(await pull("manual_review")).toMatchObject({
        status: "COMPLETED",
        conflictCount: 1,
      });
      const rejected = await getExportPreview(testProjectId, testUserId);
      expect(
        rejected.files.find((item) => item.kind === "variables")?.content
      ).toContain("default both_mode = True");
      expect(
        rejected.files.find((item) => item.kind === "stats")?.content
      ).toContain("default starting_points = 120");

      remote.set(path, remoteEdit + "\n# New remote revision");
      expect(await pull("gitlab_wins")).toMatchObject({ status: "COMPLETED" });
      declarations[0] = "default both_mode = False";
      declarations[4] = "default starting_points = 121";
      await assertPush();
    });

    describe.each([
      "branchforge_wins",
      "gitlab_wins",
      "manual_review",
    ] as const)("label restoration with %s", (strategy) => {
      it.each([
        ["start", "start"],
        ["start", "START"],
        ["START", "start"],
      ])(
        "keeps active %s when a deleted %s duplicate exists",
        async (activeName, deletedName) => {
          await db.insert(labelsTable).values({
            ...testScene,
            labelName: activeName,
          });
          const deletedId = testUuid("26000000", 2);
          const deletedAt = new Date("2026-09-24T18:05:24Z");
          await db.insert(labelsTable).values({
            ...testScene,
            id: deletedId,
            labelName: deletedName,
            deletedAt,
            updatedAt: new Date("2030-01-01T00:00:00Z"),
          });
          const content = 'label start:\n    "Remote dialogue"\n    return';
          // A clean baseline makes every policy accept the fetched content.
          await db
            .update(projectFiles)
            .set({
              content: testGitlabFile.content,
              contentHash: calculateContentHash(testGitlabFile.content),
              remoteContentHash: calculateContentHash(testGitlabFile.content),
            })
            .where(eq(projectFiles.id, testGitlabFileId));
          vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
            { name: "script.rpy", path: "game/script.rpy" },
          ]);
          vi.spyOn(
            gitlabRepoService,
            "getFileContentWithMetadata"
          ).mockResolvedValue({
            content,
            lastCommitId: testCommitId("remote-rev"),
            contentSha256: null,
            blobId: null,
          });
          const result = await importFromGitlab(
            testProjectId,
            testUserId,
            testBranch,
            strategy
          );
          expect(result.status).toBe("COMPLETED");
          const rows = await db
            .select()
            .from(labelsTable)
            .where(eq(labelsTable.projectFileId, testGitlabFileId));
          expect(rows).toHaveLength(2);
          expect(
            rows.find((row) => row.id === testScene.id)?.deletedAt
          ).toBeNull();
          expect(rows.find((row) => row.id === deletedId)?.deletedAt).toEqual(
            deletedAt
          );
          const lines = await db
            .select()
            .from(labelLines)
            .where(eq(labelLines.labelId, testScene.id));
          expect(JSON.stringify(lines)).toContain("Remote dialogue");
          expect(rows.find((row) => row.id === testScene.id)?.labelName).toBe(
            "start"
          );
          await labelsService.updateLabel(testScene.id, testUserId, {
            labelName: "renamed_start",
          });
          const [renamedFile] = await db
            .select()
            .from(projectFiles)
            .where(eq(projectFiles.id, testGitlabFileId));
          expect(renamedFile.content).toContain("label renamed_start:");
        }
      );

      it("prefers an exact deleted identity over a newer case variant", async () => {
        const deletedAt = new Date("2026-09-24");
        await db.insert(labelsTable).values([
          { ...testScene, deletedAt, updatedAt: new Date("2025-01-01") },
          {
            ...testScene,
            id: testUuid("26000000", 2),
            labelName: "START",
            deletedAt,
            updatedAt: new Date("2026-01-01"),
          },
        ]);
        await db
          .update(projectFiles)
          .set({
            contentHash: calculateContentHash(testGitlabFile.content),
            remoteContentHash: calculateContentHash(testGitlabFile.content),
          })
          .where(eq(projectFiles.id, testGitlabFileId));
        vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
          { name: "script.rpy", path: "game/script.rpy" },
        ]);
        vi.spyOn(
          gitlabRepoService,
          "getFileContentWithMetadata"
        ).mockResolvedValue({
          content: 'label start:\n    "Exact identity"\n    return',
          lastCommitId: testCommitId("remote-rev"),
          contentSha256: null,
          blobId: null,
        });
        const result = await importFromGitlab(
          testProjectId,
          testUserId,
          testBranch,
          strategy
        );
        expect(result.status).toBe("COMPLETED");
        const rows = await db
          .select()
          .from(labelsTable)
          .where(eq(labelsTable.projectFileId, testGitlabFileId));
        expect(
          rows.filter((row) => row.deletedAt === null).map((row) => row.id)
        ).toEqual([testScene.id]);
      });

      it.each([false, true])(
        "rolls back case-distinct labels rather than sharing a row (existing: %s)",
        async (existing) => {
          if (existing) {
            await db
              .insert(labelsTable)
              .values({ ...testScene, labelName: "START" });
          }
          await db
            .update(projectFiles)
            .set({
              contentHash: calculateContentHash(testGitlabFile.content),
              remoteContentHash: calculateContentHash(testGitlabFile.content),
            })
            .where(eq(projectFiles.id, testGitlabFileId));
          const [beforeFile] = await db
            .select()
            .from(projectFiles)
            .where(eq(projectFiles.id, testGitlabFileId));
          const beforeLabels = await db
            .select()
            .from(labelsTable)
            .where(eq(labelsTable.projectFileId, testGitlabFileId));
          vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
            { name: "script.rpy", path: "game/script.rpy" },
          ]);
          vi.spyOn(
            gitlabRepoService,
            "getFileContentWithMetadata"
          ).mockResolvedValue({
            content:
              'label start:\n    "Lower"\n    return\nlabel START:\n    "Upper"\n    return',
            lastCommitId: testCommitId("remote-rev"),
            contentSha256: null,
            blobId: null,
          });
          const result = await importFromGitlab(
            testProjectId,
            testUserId,
            testBranch,
            strategy
          );
          expect(result.status).toBe("FAILED");
          const [afterFile] = await db
            .select()
            .from(projectFiles)
            .where(eq(projectFiles.id, testGitlabFileId));
          expect(afterFile).toEqual(beforeFile);
          const afterLabels = await db
            .select()
            .from(labelsTable)
            .where(eq(labelsTable.projectFileId, testGitlabFileId));
          expect(afterLabels).toEqual(beforeLabels);
        }
      );

      it("restores the newest deleted match with a stable ID tie-breaker", async () => {
        const olderId = testUuid("26000000", 3);
        const otherId = testUuid("26000000", 2);
        for (const [id, updatedAt] of [
          [olderId, new Date("2025-01-01")],
          [otherId, new Date("2026-01-01")],
          [testScene.id, new Date("2026-01-01")],
        ] as const) {
          await db.insert(labelsTable).values({
            ...testScene,
            id,
            labelName: "START",
            deletedAt: new Date("2026-09-24"),
            updatedAt,
          });
        }
        await db
          .update(projectFiles)
          .set({
            contentHash: calculateContentHash(testGitlabFile.content),
            remoteContentHash: calculateContentHash(testGitlabFile.content),
          })
          .where(eq(projectFiles.id, testGitlabFileId));
        vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
          { name: "script.rpy", path: "game/script.rpy" },
        ]);
        vi.spyOn(
          gitlabRepoService,
          "getFileContentWithMetadata"
        ).mockResolvedValue({
          content: 'label start:\n    "Restored dialogue"\n    return',
          lastCommitId: testCommitId("remote-rev"),
          contentSha256: null,
          blobId: null,
        });
        const result = await importFromGitlab(
          testProjectId,
          testUserId,
          testBranch,
          strategy
        );
        expect(result.status).toBe("COMPLETED");
        const rows = await db
          .select()
          .from(labelsTable)
          .where(eq(labelsTable.projectFileId, testGitlabFileId));
        expect(rows).toHaveLength(3);
        expect(
          rows.filter((row) => row.deletedAt === null).map((row) => row.id)
        ).toEqual([testScene.id]);
        const lines = await db
          .select()
          .from(labelLines)
          .where(eq(labelLines.labelId, testScene.id));
        expect(JSON.stringify(lines)).toContain("Restored dialogue");
        expect(rows.find((row) => row.id === testScene.id)?.labelName).toBe(
          "start"
        );
        await labelsService.updateLabel(testScene.id, testUserId, {
          labelName: "renamed_start",
        });
        const [renamedFile] = await db
          .select()
          .from(projectFiles)
          .where(eq(projectFiles.id, testGitlabFileId));
        expect(renamedFile.content).toContain("label renamed_start:");
      });
    });

    it("preserves known character-source recovery guidance", async () => {
      const preservation =
        await import("../character-source-preservation.service.js");
      const message =
        "A character cannot be excluded until its source can be preserved.";
      const conflict = new ConflictError(message);
      conflict.userMessage = message;
      vi.spyOn(
        preservation,
        "ensureCharacterSourcePreservation"
      ).mockRejectedValueOnce(conflict);
      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "gitlab_wins"
      );
      expect(result.errorMessage).toBe(message);
      expect(result.status).toBe("FAILED");
      const [stored] = await db
        .select()
        .from(gitlabSyncOperations)
        .where(eq(gitlabSyncOperations.id, result.id));
      expect(stored.errorMessage).toBe(message);
    });

    it("preserves recovery guidance when structural edits arrive during fetch", async () => {
      const [before] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
        testCommitId("remote-rev")
      );
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
        { name: "script.rpy", path: "game/script.rpy" },
      ]);
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockImplementation(async () => {
        await db.insert(projectFilePendingOperations).values({
          projectId: testProjectId,
          projectFileId: testGitlabFileId,
          operation: "CREATE",
          remoteBasePath: "game/script.rpy",
          localPath: "game/script.rpy",
        });
        return {
          content: 'label start:\n    "Remote content"\n    return',
          lastCommitId: testCommitId("remote-rev"),
          contentSha256: null,
          blobId: null,
        };
      });
      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "gitlab_wins"
      );
      const message =
        "Push or discard your structural file changes before pulling from GitLab";
      expect(result.status).toBe("FAILED");
      expect(result.errorMessage).toBe(message);
      const [stored] = await db
        .select()
        .from(gitlabSyncOperations)
        .where(eq(gitlabSyncOperations.id, result.id));
      expect(stored.errorMessage).toBe(message);
      const [after] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(after.content).toBe(before.content);
      const pending = await db
        .select()
        .from(projectFilePendingOperations)
        .where(eq(projectFilePendingOperations.projectId, testProjectId));
      expect(pending).toHaveLength(1);
    });

    function mockCharacterPull(content: string) {
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
        { name: "script.rpy", path: "game/script.rpy" },
      ]);
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockResolvedValue({
        content,
        lastCommitId: testCommitId("character-review-rev"),
        contentSha256: null,
        blobId: null,
      });
      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [],
        characters: [],
        fileType: "SETTINGS",
      });
    }

    it("preserves narrator styling and reviews styling-only accepted GitLab pulls", async () => {
      const narrator =
        'define narrator = Character(None, what_color="#cfcfcf", what_italic=True)';
      const raw =
        narrator +
        '\ndefine hero = Character("Hero", who_color="#ABC", what_italic=False, what_font="old.ttf")\n';
      mockCharacterPull(raw);
      const first = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "gitlab_wins"
      );
      expect(first.status, first.errorMessage ?? undefined).toBe("COMPLETED");
      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file.content).toContain(narrator);
      const [character] = await db
        .select()
        .from(characters)
        .where(eq(characters.projectId, testProjectId));
      expect(character.renpyTag).toBe("hero");
      expect(character.sourceDefinition?.declaration).toContain(
        'what_font="old.ttf"'
      );
      mockCharacterPull(raw.replace("old.ttf", "new.ttf"));
      const second = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "gitlab_wins"
      );
      expect(second.status, second.errorMessage ?? undefined).toBe("COMPLETED");
      expect(
        second.characterReview?.conflicts.find((entry) => entry.tag === "hero")
          ?.changedFields
      ).toContain("definition");
      const [unchanged] = await db
        .select()
        .from(characters)
        .where(eq(characters.id, character.id));
      expect(unchanged.sourceDefinition?.declaration).toContain(
        'what_font="old.ttf"'
      );
      const detection = await charactersService.detectCharacters(
        testProjectId,
        testUserId
      );
      expect(
        detection.conflicts.find((entry) => entry.tag === "hero")
          ?.detectedDefinition
      ).toContain('what_font="new.ttf"');
    });

    it("reviews auto-promoted discoveries against pre-pull rows and keeps repeated pulls unchanged", async () => {
      const content = 'define boss = Character(boss_name, color="#ABC")\n';
      mockCharacterPull(content);
      const first = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "gitlab_wins"
      );
      expect(first.status, first.errorMessage ?? undefined).toBe("COMPLETED");
      expect(first.characterReview).toMatchObject({
        existingTags: [],
        conflicts: [],
        characters: [
          expect.objectContaining({ tag: "boss", nameType: "variable" }),
        ],
      });
      const [stored] = await db
        .select()
        .from(characters)
        .where(eq(characters.projectId, testProjectId));
      expect(stored).toMatchObject({
        name: "boss_name",
        nameType: "variable",
        color: "#AABBCC",
      });
      await db
        .update(characters)
        .set({
          displayName: "Custom boss",
          isNarrator: true,
          isLoveInterest: true,
        })
        .where(eq(characters.id, stored.id));
      const repeated = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "gitlab_wins"
      );
      expect(repeated.characterReview).toMatchObject({
        existingTags: ["boss"],
        conflicts: [],
      });
      const [preserved] = await db
        .select()
        .from(characters)
        .where(eq(characters.id, stored.id));
      expect(preserved).toMatchObject({
        displayName: "Custom boss",
        isNarrator: true,
        isLoveInterest: true,
      });
    });

    it("shows source differences without applying them during pull", async () => {
      await db
        .insert(characters)
        .values({ ...testCharacter, displayName: "My Sylvie" });
      mockCharacterPull('define s = Character("Changed", color="#FF0000")\n');
      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "gitlab_wins"
      );
      expect(result.characterReview?.conflicts).toEqual([
        expect.objectContaining({
          tag: "s",
          changedFields: ["name", "color"],
          existingDisplayName: "My Sylvie",
          detectedName: "Changed",
        }),
      ]);
      const [stored] = await db
        .select()
        .from(characters)
        .where(eq(characters.id, testCharacter.id));
      expect(stored).toMatchObject({
        name: "Sylvie",
        displayName: "My Sylvie",
        isLoveInterest: true,
      });
    });

    it("omits character definitions from a rejected remote file", async () => {
      const local = 'label start:\n    "Local edit"\n';
      await db
        .update(projectFiles)
        .set({
          content: local,
          contentHash: calculateContentHash(local),
          lastPushedContentHash: "older",
          remoteContentHash: "older-remote",
        })
        .where(eq(projectFiles.id, testGitlabFileId));
      mockCharacterPull('define remote_only = Character("Remote")\n');
      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "branchforge_wins"
      );
      expect(result.status, result.errorMessage ?? undefined).toBe("COMPLETED");
      expect(result.characterReview).toMatchObject({
        characters: [],
        conflicts: [],
      });
      expect(
        await db
          .select()
          .from(characters)
          .where(eq(characters.projectId, testProjectId))
      ).toEqual([]);
    });

    it.each([
      {
        scenario: "accepted raw remote content",
        conflict: false,
        diverged: false,
        expectedTags: ["detected"],
      },
      {
        scenario: "conflicting remote content",
        conflict: true,
        diverged: false,
        expectedTags: [],
      },
      {
        scenario: "remote content that differs from accepted content",
        conflict: false,
        diverged: true,
        expectedTags: [],
      },
    ])(
      "detects safely from $scenario",
      async ({ conflict, diverged, expectedTags }) => {
        const remote =
          'define detected = Character("Detected")\nlabel start:\n    "Remote dialogue"\n';
        const cleaned = extractAndStripRpySymbols(remote).cleanedContent;
        const accepted = diverged
          ? 'label start:\n    "Local dialogue"\n'
          : cleaned;
        await db
          .update(projectFiles)
          .set({
            content: accepted,
            // Detection must compare actual accepted content, not a stale stored hash.
            contentHash: "stale-hash",
            remoteContent: remote,
            originalContent: 'define historical = Character("Historical")\n',
            hasRemoteConflict: conflict,
          })
          .where(eq(projectFiles.id, testGitlabFileId));
        const result = await charactersService.detectCharacters(
          testProjectId,
          testUserId
        );
        expect(result.characters.map((c) => c.tag)).toEqual(expectedTags);
      }
    );

    it("does not resurrect historical definitions after a cleaned file returns from GitLab", async () => {
      const cleaned = 'label start:\n    "Cleaned"\n';
      const original = 'define old = Character("Old")\n' + cleaned;
      await db
        .update(projectFiles)
        .set({
          content: cleaned,
          contentHash: calculateContentHash(cleaned),
          lastPushedContentHash: calculateContentHash(cleaned),
          originalContent: original,
          remoteContentHash: calculateContentHash(original),
        })
        .where(eq(projectFiles.id, testGitlabFileId));
      mockCharacterPull(cleaned);
      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "gitlab_wins"
      );
      expect(result.status, result.errorMessage ?? undefined).toBe("COMPLETED");
      expect(result.characterReview).toMatchObject({
        characters: [],
        conflicts: [],
      });
      const detection = await charactersService.detectCharacters(
        testProjectId,
        testUserId
      );
      expect(detection.characters).toEqual([]);
      const [stored] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(stored.originalContent).toBe(original);
    });

    it("should import files from GitLab", async () => {
      // Mock the GitLab service
      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
        "abc123def456"
      );
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
        { name: "script.rpy", path: "game/script.rpy" } as any,
      ]);

      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockResolvedValue({
        content: 'label start:\n    "Imported content"\n    return',
        lastCommitId: testCommitId("remote-rev-import-1"),
        contentSha256: null,
        blobId: null,
      });

      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [
          {
            label: "start",
            lineNumber: 1,
            dialogue: [
              { speaker: null, text: "Imported content", lineNumber: 2 },
            ],
            choices: [],
            jumps: [],
          },
        ],
        characters: [],
        fileType: "STORY",
      });

      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "branchforge_wins" as ConflictResolution
      );

      expect(result).toMatchObject({
        projectId: testProjectId,
        operation: "IMPORT",
        status: "COMPLETED",
        branch: testBranch,
        conflictCount: 0,
      });

      // Verify gitlab file was created
      const [gitlabFile] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.filePath, "game/script.rpy"));
      expect(gitlabFile).toBeDefined();
      expect(gitlabFile?.content).toBe(
        'label start:\n    "Imported content"\n    return'
      );

      // Verify scene was created with linkage
      const [scene] = await db
        .select()
        .from(labelsTable)
        .where(eq(labelsTable.title, "start"));
      expect(scene).toBeDefined();
      expect(scene?.projectFileId).toBe(gitlabFile?.id);
      expect(scene?.labelName).toBe("start");

      // Cleanup
      if (scene) {
        await db.delete(labelLines).where(eq(labelLines.labelId, scene.id));
        await db.delete(labelsTable).where(eq(labelsTable.id, scene.id));
      }
      if (gitlabFile) {
        await db.delete(projectFiles).where(eq(projectFiles.id, gitlabFile.id));
      }
    });

    it("should handle import from empty repository", async () => {
      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
        "abc123def456"
      );
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([]);

      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "branchforge_wins" as ConflictResolution
      );

      expect(result).toMatchObject({
        status: "COMPLETED",
        conflictCount: 0,
      });
    });

    it("rejects pull results fetched while a push completes", async () => {
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockImplementationOnce(
        async () => {
          await recordCompletedExport(testCommitId("concurrent-export"));
          return [];
        }
      );
      expect(
        await importFromGitlab(
          testProjectId,
          testUserId,
          testBranch,
          "branchforge_wins"
        )
      ).toMatchObject({
        status: "FAILED",
        errorMessage: expect.stringContaining(
          "push completed while pull data was loading"
        ),
      });
    });

    it("should handle gitlab_wins conflict resolution", async () => {
      const localContent = 'label start:\n    "Local unpushed"\n    return';
      const remoteContent =
        'label start:\n    "Updated from GitLab"\n    return';
      await db
        .update(projectFiles)
        .set({
          content: localContent,
          contentHash: calculateContentHash(localContent),
          lastPushedContentHash: "stale-pushed-baseline",
          remoteContentHash: calculateContentHash(
            'label start:\n    "Previous remote"\n    return'
          ),
          originalContent: 'label start:\n    "Previous remote"\n    return',
        })
        .where(eq(projectFiles.id, testGitlabFileId));
      await db.insert(labelsTable).values(testScene);

      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
        "abc123def456"
      );
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
        { name: "script.rpy", path: "game/script.rpy" } as any,
      ]);

      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockResolvedValue({
        content: remoteContent,
        lastCommitId: testCommitId("remote-rev-import-2"),
        contentSha256: null,
        blobId: null,
      });

      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [
          {
            label: "start",
            lineNumber: 1,
            dialogue: [
              { speaker: null, text: "Updated from GitLab", lineNumber: 2 },
            ],
            choices: [],
            jumps: [],
          },
        ],
        characters: [],
        fileType: "STORY",
      });

      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "gitlab_wins" as ConflictResolution
      );

      expect(result.status).toBe("COMPLETED");
      expect(result.conflictCount).toBe(0);

      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file?.content).toBe(remoteContent);
      expect(file?.hasRemoteConflict).toBe(false);
    });

    it("should handle manual_review conflict resolution", async () => {
      const localContent = 'label start:\n    "Local unpushed"\n    return';
      const remoteContent =
        'label start:\n    "Conflicting content"\n    return';
      await db
        .update(projectFiles)
        .set({
          content: localContent,
          contentHash: calculateContentHash(localContent),
          lastPushedContentHash: "stale-pushed-baseline",
          remoteContentHash: calculateContentHash(
            'label start:\n    "Previous remote"\n    return'
          ),
          originalContent: 'label start:\n    "Previous remote"\n    return',
        })
        .where(eq(projectFiles.id, testGitlabFileId));
      await db.insert(labelsTable).values(testScene);

      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
        "abc123def456"
      );
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
        { name: "script.rpy", path: "game/script.rpy" } as any,
      ]);

      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockResolvedValue({
        content: remoteContent,
        lastCommitId: testCommitId("remote-rev-import-3"),
        contentSha256: null,
        blobId: null,
      });

      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [
          {
            label: "start",
            lineNumber: 1,
            dialogue: [
              { speaker: null, text: "Conflicting content", lineNumber: 2 },
            ],
            choices: [],
            jumps: [],
          },
        ],
        characters: [],
        fileType: "STORY",
      });

      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "manual_review" as ConflictResolution
      );

      expect(result.status).toBe("COMPLETED");
      expect(result.conflictCount).toBeGreaterThanOrEqual(1);

      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file?.content).toBe(localContent);
      expect(file?.hasRemoteConflict).toBe(true);
      expect(file?.remoteContentHash).toBe(calculateContentHash(remoteContent));
    });

    it("preserves dirty local content under branchforge_wins (H1)", async () => {
      const localContent = 'label start:\n    "Local unpushed"\n    return';
      const remoteContent = 'label start:\n    "Remote wins text"\n    return';
      await db
        .update(projectFiles)
        .set({
          content: localContent,
          contentHash: calculateContentHash(localContent),
          lastPushedContentHash: "stale-pushed-baseline",
          remoteContentHash: calculateContentHash(
            'label start:\n    "Previous remote"\n    return'
          ),
          originalContent: 'label start:\n    "Previous remote"\n    return',
        })
        .where(eq(projectFiles.id, testGitlabFileId));
      await db.insert(labelsTable).values(testScene);

      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
        "abc123def456"
      );
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
        { name: "script.rpy", path: "game/script.rpy" } as any,
      ]);
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockResolvedValue({
        content: remoteContent,
        lastCommitId: testCommitId("remote-rev-h1"),
        contentSha256: null,
        blobId: null,
      });
      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [
          {
            label: "start",
            lineNumber: 1,
            dialogue: [
              { speaker: null, text: "Remote wins text", lineNumber: 2 },
            ],
            choices: [],
            jumps: [],
          },
        ],
        characters: [],
        fileType: "STORY",
      });

      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "branchforge_wins" as ConflictResolution
      );

      expect(result.status).toBe("COMPLETED");

      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file?.content).toBe(localContent);
      expect(file?.contentHash).toBe(calculateContentHash(localContent));
      expect(file?.lastPushedContentHash).toBe("stale-pushed-baseline");
      expect(file?.hasRemoteConflict).toBe(true);
      expect(file?.remoteContentHash).toBe(calculateContentHash(remoteContent));
    });

    it("preserves dirty SETTINGS file content under branchforge_wins (H1)", async () => {
      const localContent = 'define config.name = _("Local Game")\n';
      const remoteContent = 'define config.name = _("Remote Game")\n';
      await db
        .update(projectFiles)
        .set({
          fileType: "SETTINGS",
          content: localContent,
          contentHash: calculateContentHash(localContent),
          lastPushedContentHash: "stale-settings-baseline",
          remoteContentHash: calculateContentHash(
            'define config.name = _("Old Game")\n'
          ),
          originalContent: 'define config.name = _("Old Game")\n',
        })
        .where(eq(projectFiles.id, testGitlabFileId));

      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
        "abc123def456"
      );
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
        { name: "script.rpy", path: "game/script.rpy" } as any,
      ]);
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockResolvedValue({
        content: remoteContent,
        lastCommitId: testCommitId("remote-rev-settings"),
        contentSha256: null,
        blobId: null,
      });
      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [],
        characters: [],
        fileType: "SETTINGS",
      });

      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "branchforge_wins" as ConflictResolution
      );

      expect(result.status).toBe("COMPLETED");
      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file?.content).toBe(localContent);
      expect(file?.lastPushedContentHash).toBe("stale-settings-baseline");
      expect(file?.hasRemoteConflict).toBe(true);
    });

    it("imports remote-only changes under branchforge_wins when local is clean", async () => {
      const localContent = 'label start:\n    "Synced"\n    return';
      const remoteContent =
        'label start:\n    "Remote only change"\n    return';
      const localHash = calculateContentHash(localContent);
      await db
        .update(projectFiles)
        .set({
          content: localContent,
          contentHash: localHash,
          lastPushedContentHash: localHash,
          remoteContentHash: calculateContentHash(localContent),
          originalContent: localContent,
          hasRemoteConflict: false,
        })
        .where(eq(projectFiles.id, testGitlabFileId));

      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
        "abc123def456"
      );
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
        { name: "script.rpy", path: "game/script.rpy" } as any,
      ]);
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockResolvedValue({
        content: remoteContent,
        lastCommitId: testCommitId("remote-rev-clean"),
        contentSha256: null,
        blobId: null,
      });
      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [
          {
            label: "start",
            lineNumber: 1,
            dialogue: [
              { speaker: null, text: "Remote only change", lineNumber: 2 },
            ],
            choices: [],
            jumps: [],
          },
        ],
        characters: [],
        fileType: "STORY",
      });

      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "branchforge_wins" as ConflictResolution
      );

      expect(result.status).toBe("COMPLETED");
      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file?.content).toBe(remoteContent);
      expect(file?.hasRemoteConflict).toBe(false);
    });

    it("fails the whole pull when any file fetch fails (M1)", async () => {
      const localContent = 'label start:\n    "Keep me"\n    return';
      await db
        .update(projectFiles)
        .set({
          content: localContent,
          contentHash: calculateContentHash(localContent),
          lastPushedContentHash: calculateContentHash(localContent),
        })
        .where(eq(projectFiles.id, testGitlabFileId));

      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
        "abc123def456"
      );
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
        { name: "script.rpy", path: "game/script.rpy" } as any,
        { name: "other.rpy", path: "game/other.rpy" } as any,
      ]);
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockImplementation(async (_projectId, _userId, path) => {
        if (path === "game/other.rpy") {
          throw new Error(
            "Failed query: select secret from private_table\nparams: sensitive-value"
          );
        }
        return {
          content: 'label start:\n    "Remote"\n    return',
          lastCommitId: testCommitId("remote-rev-partial-fetch"),
          contentSha256: null,
          blobId: null,
        };
      });

      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "gitlab_wins" as ConflictResolution
      );

      expect(result.status).toBe("FAILED");
      expect(result.errorMessage).toBe(
        "Import failed. Try again. If the problem persists, contact your administrator."
      );
      const [savedFailure] = await db
        .select()
        .from(gitlabSyncOperations)
        .where(eq(gitlabSyncOperations.id, result.id));
      expect(savedFailure.errorMessage).toBe(
        "Import failed. Try again. If the problem persists, contact your administrator."
      );

      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file?.content).toBe(localContent);
    });

    it("rolls back file upserts when incoming-jump recompute fails (M1)", async () => {
      const localContent = 'label start:\n    "Before import"\n    return';
      const remoteContent = 'label start:\n    "After import"\n    return';
      await db
        .update(projectFiles)
        .set({
          content: localContent,
          contentHash: calculateContentHash(localContent),
          lastPushedContentHash: calculateContentHash(localContent),
          remoteContentHash: calculateContentHash(localContent),
          originalContent: localContent,
        })
        .where(eq(projectFiles.id, testGitlabFileId));

      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
        "abc123def456"
      );
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
        { name: "script.rpy", path: "game/script.rpy" } as any,
      ]);
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockResolvedValue({
        content: remoteContent,
        lastCommitId: testCommitId("remote-rev-rollback"),
        contentSha256: null,
        blobId: null,
      });
      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [
          {
            label: "start",
            lineNumber: 1,
            dialogue: [{ speaker: null, text: "After import", lineNumber: 2 }],
            choices: [],
            jumps: [],
          },
        ],
        characters: [],
        fileType: "STORY",
      });
      vi.spyOn(
        labelsService,
        "updateIncomingJumpsForLabels"
      ).mockRejectedValueOnce(
        new Error(
          "Failed query: update private_table set secret = $1\nparams: sensitive-value"
        )
      );

      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "gitlab_wins" as ConflictResolution
      );

      expect(result.status).toBe("FAILED");
      expect(result.errorMessage).toBe(
        "Import failed. Try again. If the problem persists, contact your administrator."
      );
      const [savedFailure] = await db
        .select()
        .from(gitlabSyncOperations)
        .where(eq(gitlabSyncOperations.id, result.id));
      expect(savedFailure.errorMessage).toBe(
        "Import failed. Try again. If the problem persists, contact your administrator."
      );

      const [file] = await db
        .select()
        .from(projectFiles)
        .where(eq(projectFiles.id, testGitlabFileId));
      expect(file?.content).toBe(localContent);
      expect(file?.contentHash).toBe(calculateContentHash(localContent));
    });

    it("should handle API errors", async () => {
      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
        "abc123def456"
      );
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockRejectedValue(
        new Error("API Error")
      );

      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "branchforge_wins" as ConflictResolution
      );

      expect(result).toMatchObject({
        status: "FAILED",
        errorMessage:
          "Import failed. Try again. If the problem persists, contact your administrator.",
      });
    });

    it("should handle invalid RPY content gracefully", async () => {
      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
        "abc123def456"
      );
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
        { name: "script.rpy", path: "game/script.rpy" } as any,
      ]);

      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockResolvedValue({
        content: "invalid rpy content",
        lastCommitId: testCommitId("remote-rev-import-4"),
        contentSha256: null,
        blobId: null,
      });

      // Parse should still work, just return empty labels
      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockReturnValue({
        labels: [],
        characters: [],
        fileType: "STORY",
      });

      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "branchforge_wins" as ConflictResolution
      );

      expect(result.status).toBe("COMPLETED");
    });

    it("imports protected standard files verbatim without promoting symbols", async () => {
      const { parseRPYFileWithLabels } = await import("../rpy/parser.js");
      vi.spyOn(rpyParserService, "parseRPYFileWithLabels").mockImplementation(
        parseRPYFileWithLabels
      );
      const remote =
        'default quick_menu = True\ndefine screens_narrator = Character("Narrator")\n\nscreen quick_menu():\n    text "Menu"\n';
      vi.spyOn(gitlabRepoService, "getBranchCommitSha").mockResolvedValue(
        "abc123def456"
      );
      vi.spyOn(gitlabRepoService, "listRpyFiles").mockResolvedValue([
        { name: "gui.rpy", path: "game/gui.rpy" },
      ]);
      vi.spyOn(
        gitlabRepoService,
        "getFileContentWithMetadata"
      ).mockResolvedValue({
        content: remote,
        lastCommitId: testCommitId("remote-rev-protected"),
        contentSha256: null,
        blobId: null,
      });

      const result = await importFromGitlab(
        testProjectId,
        testUserId,
        testBranch,
        "gitlab_wins" as ConflictResolution
      );

      expect(result.status, result.errorMessage ?? undefined).toBe("COMPLETED");

      const [file] = await db
        .select()
        .from(projectFiles)
        .where(
          and(
            eq(projectFiles.projectId, testProjectId),
            eq(projectFiles.filePath, "game/gui.rpy")
          )
        );
      expect(file).toBeDefined();
      expect(file?.content).toBe(remote);
      expect(file?.fileType).toBe("SETTINGS");

      expect(result.characterReview).toMatchObject({
        characters: [],
        conflicts: [],
      });

      const [promotedVariable] = await db
        .select()
        .from(variables)
        .where(
          and(
            eq(variables.projectId, testProjectId),
            eq(variables.key, "quick_menu")
          )
        );
      expect(promotedVariable).toBeUndefined();

      const [promotedCharacter] = await db
        .select()
        .from(characters)
        .where(
          and(
            eq(characters.projectId, testProjectId),
            eq(characters.renpyTag, "screens_narrator")
          )
        );
      expect(promotedCharacter).toBeUndefined();

      const promotedLabels = await db
        .select()
        .from(labelsTable)
        .where(
          and(
            eq(labelsTable.projectId, testProjectId),
            eq(labelsTable.projectFileId, file!.id)
          )
        );
      expect(promotedLabels).toEqual([]);
    });
  });
});
