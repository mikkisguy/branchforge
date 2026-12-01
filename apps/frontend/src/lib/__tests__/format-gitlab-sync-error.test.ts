import { describe, expect, it } from "vitest";
import { formatGitLabSyncError } from "../format-gitlab-sync-error";

describe("formatGitLabSyncError", () => {
  it("replaces raw GitLab API errors with recovery guidance", () => {
    expect(
      formatGitLabSyncError(
        'GitLab API error: 400 - {"message":"A file with this name doesn\'t exist"}',
        "export"
      )
    ).toBe(
      "Export failed. Check your GitLab connection, branch name, and permissions, then try again."
    );
  });

  it("keeps existing conflict guidance", () => {
    expect(
      formatGitLabSyncError(
        "Conflict: remote file changed since the last sync: game/script.rpy",
        "export"
      )
    ).toBe(
      "Conflict: remote file changed since the last sync: game/script.rpy"
    );
  });

  it("preserves generated file ownership guidance", () => {
    const message =
      "Conflict: verify ownership of this generated file path in GitLab and BranchForge before retrying: game/branchforge_variables.rpy";
    expect(formatGitLabSyncError(message, "export")).toBe(message);
  });

  it.each([
    "Conflict: resolve the duplicate declaration before retrying. GitLab file: game/extra.rpy",
    "Conflict: resolve the duplicate declaration in the unimported GitLab source before retrying.",
  ])("preserves remote declaration guidance", (message) => {
    expect(formatGitLabSyncError(message, "export")).toBe(message);
  });

  it.each(["export", "import"] as const)(
    "replaces internal error details for %s",
    (operation) => {
      const generic =
        operation === "import"
          ? "Import failed. Try again. If the problem persists, contact your administrator."
          : "Export failed. Check your GitLab connection, branch name, and permissions, then try again.";
      const unsafeMessages = [
        "Failed query: select * from users params: [secret-token]",
        "TypeError: request failed\n    at sync.ts:42",
        'GitLab API error: 500 - {"message":"private upstream details"}',
        "Conflict: arbitrary internal database failure",
        "Export failed. query params: [secret-token]",
      ];

      for (const message of unsafeMessages) {
        expect(formatGitLabSyncError(message, operation)).toBe(generic);
      }
    }
  );

  it("preserves export recovery guidance for an unverified attempt", () => {
    const message =
      "BranchForge could not verify the previous GitLab push. Check the target branch and retry the same push, or contact your administrator.";
    expect(formatGitLabSyncError(message, "export")).toBe(message);
  });

  it("preserves safe push-rule guidance", () => {
    const message =
      "GitLab rejected the push in a pre-receive hook. Check the target branch permissions and repository push rules.";
    expect(formatGitLabSyncError(message, "export")).toBe(message);
  });

  it("preserves instructions for continuing export recovery", () => {
    const message =
      "GitLab push verification is still in progress. Select Recover previous export again to continue.";
    expect(formatGitLabSyncError(message, "export")).toBe(message);
  });

  it("explains when a pending export prevents import", () => {
    const message =
      "Retry the previous GitLab push before pulling changes into this project.";
    expect(formatGitLabSyncError(message, "import")).toBe(message);
  });

  it("preserves neutral import failure guidance", () => {
    const message =
      "Import failed. Try again. If the problem persists, contact your administrator.";
    expect(formatGitLabSyncError(message, "import")).toBe(message);
  });

  it("preserves known safe recovery guidance", () => {
    expect(
      formatGitLabSyncError(
        "Push or discard your structural file changes before pulling from GitLab",
        "import"
      )
    ).toBe(
      "Push or discard your structural file changes before pulling from GitLab"
    );
  });
});
