import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildGitExportCommit,
  isRefTransactionRejection,
} from "../gitlab/gitlab-conditional-push.js";
import { declarationFingerprint } from "../gitlab/gitlab-export-dependencies.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

describe("buildGitExportCommit", () => {
  it.each(["sha1", "sha256"])(
    "commits the ordered batch without replacing unrelated tree entries (%s)",
    async (format) => {
      const directory = await mkdtemp(join(tmpdir(), "branchforge-git-test-"));
      try {
        git(
          directory,
          "init",
          "-q",
          "--template=",
          `--object-format=${format}`
        );
        for (const file of ["Asset.bin", "Story.rpy", "Deleted.rpy"]) {
          await writeFile(join(directory, file), file);
          git(directory, "add", "--", file);
        }
        git(directory, "update-index", "--chmod=+x", "Story.rpy");
        git(
          directory,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "-qm",
          "base"
        );
        const parent = git(directory, "rev-parse", "HEAD");
        const commit = await buildGitExportCommit(
          directory,
          parent,
          "Reviewed export",
          [
            {
              action: "move",
              previousPath: "Story.rpy",
              filePath: "temporary.rpy",
            },
            {
              action: "move",
              previousPath: "temporary.rpy",
              filePath: "story.rpy",
              content: "new story",
            },
            { action: "delete", filePath: "Deleted.rpy" },
            { action: "create", filePath: "extra.rpy", content: "new file" },
          ],
          { name: "Test", email: "test@example.invalid" }
        );
        expect(git(directory, "show", "-s", "--format=%P", commit)).toBe(
          parent
        );
        expect(git(directory, "ls-tree", "--name-only", commit)).toBe(
          "Asset.bin\nextra.rpy\nstory.rpy"
        );
        expect(git(directory, "ls-tree", commit, "story.rpy")).toMatch(
          /^100755 /
        );
        expect(git(directory, "show", `${commit}:story.rpy`)).toBe("new story");
        expect(git(directory, "rev-parse", `${commit}:Asset.bin`)).toBe(
          git(directory, "rev-parse", `${parent}:Asset.bin`)
        );
        expect(git(directory, "rev-parse", "HEAD")).toBe(parent);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  );
});

describe("atomic publication guard", () => {
  it("cannot publish to a reassigned repository that shares the expected branch tip", async () => {
    const directory = await mkdtemp(join(tmpdir(), "branchforge-guard-test-"));
    try {
      const first = join(directory, "first");
      const reassigned = join(directory, "reassigned");
      const work = join(directory, "work");
      await Promise.all([first, reassigned, work].map((path) => mkdir(path)));
      for (const repo of [first, reassigned, work])
        git(
          repo,
          "init",
          "-q",
          "--template=",
          "-b",
          "main",
          ...(repo === work ? [] : ["--bare"])
        );
      await writeFile(join(work, "story.rpy"), "base");
      git(work, "add", "story.rpy");
      git(
        work,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "base"
      );
      const parent = git(work, "rev-parse", "HEAD");
      const target = "refs/heads/main";
      const guard =
        "refs/tags/branchforge-export-guard-00000000-0000-0000-0000-000000000001";
      for (const repo of [first, reassigned]) {
        git(work, "push", repo, `${parent}:${target}`);
      }
      git(work, "push", first, `${parent}:${guard}`);
      const commit = await buildGitExportCommit(
        work,
        parent,
        "Reviewed export",
        [{ action: "update", filePath: "story.rpy", content: "reviewed" }],
        { name: "Test", email: "test@example.invalid" }
      );
      const pushArgs = (repo: string) => [
        "push",
        "--atomic",
        "--no-thin",
        `--force-with-lease=${target}:${parent}`,
        `--force-with-lease=${guard}:${parent}`,
        repo,
        `${commit}:${target}`,
        `:${guard}`,
      ];
      const rejected = spawnSync("git", pushArgs(reassigned), { cwd: work });
      expect(rejected.status).toBe(1);
      expect(git(reassigned, "rev-parse", target)).toBe(parent);
      expect(git(first, "rev-parse", guard)).toBe(parent);
      git(work, ...pushArgs(first));
      expect(git(first, "rev-parse", target)).toBe(commit);
      expect(
        spawnSync("git", ["show-ref", "--verify", guard], { cwd: first }).status
      ).not.toBe(0);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("atomic push retry classification", () => {
  it("allows revalidation after a definite server-side ref rejection", () => {
    expect(
      isRefTransactionRejection("[remote rejected] (atomic transaction failed)")
    ).toBe(true);
    expect(isRefTransactionRejection("[rejected] (stale info)")).toBe(true);
    expect(
      isRefTransactionRejection("[remote rejected] (pre-receive hook declined)")
    ).toBe(false);
    expect(
      isRefTransactionRejection("[remote failure] (unexpected disconnect)")
    ).toBe(false);
  });
});

describe("declarationFingerprint", () => {
  it("tracks relevant multiline declarations and ignores unrelated text", () => {
    const keys = new Set(["has_key"]);
    const source = "default has_key = (\n    True # relevant value\n)\n";
    const fingerprint = declarationFingerprint(source, keys);
    expect(
      declarationFingerprint(
        source.replace("# relevant value", "# new comment") +
          "default unrelated = 1",
        keys
      )
    ).toBe(fingerprint);
    expect(
      declarationFingerprint(
        source.replace("    True", "\n    # note\n    True"),
        keys
      )
    ).toBe(fingerprint);
    const quoted = 'default has_key = """first\n# literal\nlast"""';
    expect(declarationFingerprint(quoted, keys)).not.toBe(
      declarationFingerprint(quoted.replace("# literal", ""), keys)
    );
    expect(
      declarationFingerprint(source.replace("True", "False"), keys)
    ).not.toBe(fingerprint);
    expect(
      declarationFingerprint(
        "screen example():\n    default has_key = False\n",
        keys
      )
    ).toBe(declarationFingerprint("", keys));
  });
});
