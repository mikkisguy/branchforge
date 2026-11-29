import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePublicHost } from "../../lib/ip-validation.js";
import { RepositoryNotLinkedError } from "../../middleware/error-handler.middleware.js";
import { fetchWithTimeout } from "./gitlab-api.client.js";
import { GITLAB_EXPORT_HOOK_REJECTED } from "./gitlab-error.helpers.js";
import { getDecryptedToken } from "./gitlab-integration.service.js";
import {
  assertGitlabRepositoryIdentity,
  getGitlabProject,
  getRepositoryLink,
} from "./gitlab-repository.service.js";
import type { GitlabRepositoryIdentity } from "./gitlab-repository.service.js";
import type { BatchCommitAction } from "./gitlab-file.service.js";

import {
  publicationGuardExists,
  publicationGuardRef,
} from "./gitlab-publication-guard.js";
import type { PublicationGuard } from "./gitlab-publication-guard.js";

const COMMIT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const GIT_TIMEOUT_MS = 90_000;

export class GitLabRefChangedError extends Error {}
export class GitLabPushRejectedError extends Error {}
export class GitLabPushNotSentError extends Error {}

type GitResult = { ok: boolean; stdout: Buffer; exitCode: number | null };

function runGit(
  cwd: string,
  args: string[],
  input?: string,
  config: ReadonlyArray<readonly [string, string]> = []
): Promise<GitResult> {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: cwd,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_CONFIG_COUNT: String(config.length),
  };
  config.forEach(([name, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = name;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.https.allow=always",
        ...args,
      ],
      {
        cwd,
        env,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        encoding: "buffer",
      },
      (error, stdout) =>
        resolve({
          ok: !error,
          stdout,
          exitCode: typeof error?.code === "number" ? error.code : null,
        })
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

async function checkedGit(
  cwd: string,
  args: string[],
  input?: string,
  config?: ReadonlyArray<readonly [string, string]>
): Promise<string> {
  const result = await runGit(cwd, args, input, config);
  if (!result.ok) throw new Error("Git could not prepare the reviewed export");
  return result.stdout.toString("utf8");
}

interface GitTreeEntry {
  mode: string;
  oid: string;
}

function assertGitPath(path: string): void {
  if (
    Buffer.from(path, "utf8").toString("utf8") !== path ||
    path.includes("\0") ||
    path.includes("\\") ||
    path.split("/").some((part) => {
      const name = part.toLowerCase();
      return !name || name === "." || name === ".." || name === ".git";
    })
  ) {
    throw new Error("Invalid export file path");
  }
}

export async function buildGitExportCommit(
  directory: string,
  parent: string,
  message: string,
  actions: readonly BatchCommitAction[],
  author: { name: string; email: string }
): Promise<string> {
  await checkedGit(directory, ["read-tree", parent]);
  const index = await runGit(directory, ["ls-files", "--stage", "-z"]);
  if (!index.ok) throw new Error("Could not read the reviewed Git tree");
  // Represent paths as UTF-8 bytes so unrelated non-UTF-8 names stay distinct.
  const records = index.stdout.toString("latin1");
  const entries = new Map<string, GitTreeEntry>();
  for (const record of records.split("\0").filter(Boolean)) {
    const match = /^(\d+) ([a-f0-9]+) 0\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error("Invalid Git index entry");
    const [, mode, oid, path] = match;
    entries.set(path, { mode, oid });
  }

  const indexUpdates: string[] = [];
  const remove = (path: string) => {
    entries.delete(Buffer.from(path).toString("latin1"));
    indexUpdates.push(`0 ${"0".repeat(parent.length)}\t${path}\0`);
  };
  const cachedBlobs = new Map<string, string>();
  for (const action of actions) {
    const destination = action.filePath;
    const source = action.previousPath ?? destination;
    assertGitPath(source);
    assertGitPath(destination);
    const sourceKey = Buffer.from(source).toString("latin1");
    const destinationKey = Buffer.from(destination).toString("latin1");
    const previous = entries.get(sourceKey);
    if (action.action === "create" ? entries.has(destinationKey) : !previous) {
      throw new Error("The reviewed file state does not match the Git tree");
    }
    if (previous && !/^100(?:644|755)$/.test(previous.mode)) {
      throw new Error("Only regular files can be changed by a GitLab export");
    }
    if (action.action === "delete" || action.action === "move") remove(source);
    if (action.action === "delete") continue;
    if (
      [...entries.keys()].some(
        (path) =>
          path !== destinationKey &&
          (path.startsWith(`${destinationKey}/`) ||
            destinationKey.startsWith(`${path}/`))
      ) ||
      (action.action === "move" && entries.has(destinationKey))
    ) {
      throw new Error("A file or directory occupies the reviewed destination");
    }
    let oid = previous?.oid;
    if (action.content !== undefined) {
      oid = cachedBlobs.get(action.content);
      if (!oid) {
        oid = (
          await checkedGit(
            directory,
            ["hash-object", "-w", "--stdin"],
            action.content
          )
        ).trim();
        cachedBlobs.set(action.content, oid);
      }
    }
    if (!oid) throw new Error("Git export action had no content");
    const mode = previous?.mode ?? "100644";
    entries.set(destinationKey, { mode, oid });
    indexUpdates.push(`${mode} ${oid}\t${destination}\0`);
  }

  await checkedGit(
    directory,
    ["update-index", "-z", "--index-info"],
    indexUpdates.join("")
  );
  const tree = (await checkedGit(directory, ["write-tree"])).trim();
  const commit = (
    await checkedGit(
      directory,
      [
        "-c",
        `user.name=${author.name}`,
        "-c",
        `user.email=${author.email}`,
        "-c",
        "commit.gpgSign=false",
        "commit-tree",
        tree,
        "-p",
        parent,
        "-F",
        "-",
      ],
      message
    )
  ).trim();
  if (
    !COMMIT_ID.test(commit) ||
    (
      await checkedGit(directory, ["show", "-s", "--format=%P", commit])
    ).trim() !== parent
  ) {
    throw new Error("Git export commit was not built on the reviewed parent");
  }
  return commit;
}

interface ConditionalExport {
  projectId: string;
  userId: string;
  repository: GitlabRepositoryIdentity;
  branch: string;
  branchExisted: boolean;
  parent: string;
  actions: readonly BatchCommitAction[];
  message: string;
  guard: PublicationGuard;
}

type GuardTarget = Pick<
  ConditionalExport,
  "projectId" | "userId" | "repository" | "guard"
>;

async function prepareGitRemote(request: GuardTarget) {
  const { projectId, userId, repository } = request;
  const origin = new URL(repository.gitlabOrigin);
  const link = await getRepositoryLink(projectId);
  if (!link) throw new RepositoryNotLinkedError();
  assertGitlabRepositoryIdentity(repository, link);

  const project = await getGitlabProject(
    userId,
    repository.gitlabProjectId,
    origin.origin
  );
  const path = project?.path_with_namespace;
  if (
    project?.id !== repository.gitlabProjectId ||
    !path ||
    !/^(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)+[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(
      path
    )
  )
    throw new Error("GitLab did not provide a valid repository path");

  const addresses = await resolvePublicHost(origin.hostname);
  if (origin.protocol !== "https:" || !addresses?.length) {
    throw new Error("GitLab repository address could not be verified");
  }
  const address = addresses[0];
  const port = origin.port || "443";
  const token = await getDecryptedToken(userId);
  const credentials = Buffer.from(`oauth2:${token}`).toString("base64");
  const config = [
    [
      "http.curloptResolve",
      `${origin.hostname}:${port}:${address.includes(":") ? `[${address}]` : address}`,
    ],
    ["http.followRedirects", "false"],
    ["http.sslVerify", "true"],
    ["http.proxy", ""],
    ["http.lowSpeedLimit", "1"],
    ["http.lowSpeedTime", "30"],
    ["http.extraHeader", `Authorization: Basic ${credentials}`],
  ] as const;
  return { url: new URL(`/${path}.git`, origin).href, config, token };
}

async function readCommitAuthor(origin: string, token: string) {
  const response = await fetchWithTimeout(
    new URL("/api/v4/user", origin).href,
    {
      headers: { "PRIVATE-TOKEN": token },
      redirect: "manual",
    }
  );
  if (!response.ok) throw new Error("GitLab commit identity could not be read");
  const result = (await response.json()) as {
    name?: string;
    username?: string;
    commit_email?: string;
    email?: string;
  };
  const name = (result.name ?? result.username)?.replace(/[<>]/g, "").trim();
  const email = result.commit_email || result.email;
  if (
    !name ||
    [...name].some((character) => character.charCodeAt(0) < 32) ||
    !email ||
    email.includes("\0") ||
    !/^[^\s<>]+@[^\s<>]+$/.test(email)
  ) {
    throw new Error("GitLab did not provide a valid commit identity");
  }
  return { name, email };
}

async function initExportRepository(
  directory: string,
  parent: string
): Promise<void> {
  const version = await checkedGit(directory, ["--version"]);
  const [, major, minor] = /git version (\d+)\.(\d+)/.exec(version) ?? [];
  if (
    !COMMIT_ID.test(parent) ||
    !(Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 37))
  ) {
    throw new Error("Git export requires a supported Git version and parent");
  }
  await checkedGit(directory, [
    "init",
    "--quiet",
    "--template=",
    `--object-format=${parent.length === 40 ? "sha1" : "sha256"}`,
  ]);
}

function pushStatus(result: GitResult, ref: string): string[] | undefined {
  return result.stdout
    .toString("utf8")
    .split("\n")
    .map((line) => line.split("\t"))
    .find(([, mapping]) => mapping?.endsWith(`:${ref}`));
}

/** Successful leased deletion prevents a concurrent atomic push from landing. */
export async function releasePublicationGuard(
  request: GuardTarget
): Promise<boolean> {
  const { projectId, userId, repository, guard } = request;
  if (!(await publicationGuardExists(projectId, userId, repository, guard))) {
    return false;
  }
  const ref = publicationGuardRef(guard);
  const directory = await mkdtemp(join(tmpdir(), "branchforge-export-"));
  try {
    await initExportRepository(directory, guard.revision);
    const remote = await prepareGitRemote(request);
    const result = await runGit(
      directory,
      [
        "push",
        "--porcelain",
        "--no-follow-tags",
        "--no-verify",
        `--force-with-lease=${ref}:${guard.revision}`,
        remote.url,
        `:${ref}`,
      ],
      undefined,
      remote.config
    );
    if (!result.ok || pushStatus(result, ref)?.[0] !== "-") {
      // An atomic publication may have consumed the guard first. The
      // caller must verify the target receipt and cannot discard on this result.
      if (
        !(await publicationGuardExists(projectId, userId, repository, guard))
      ) {
        return false;
      }
      throw new Error("GitLab did not confirm removal of the export guard");
    }
    if (await publicationGuardExists(projectId, userId, repository, guard)) {
      throw new Error("GitLab still reports the export guard");
    }
    return true;
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}

/** These definite rejections permit checking whether the target moved. */
export function isRefTransactionRejection(summary: string): boolean {
  return (
    summary === "[remote rejected] (atomic transaction failed)" ||
    /^\[(?:remote )?rejected\] \((?:stale info|fetch first|non-fast-forward|failed to update ref)\)$/.test(
      summary
    )
  );
}

/** Publish exactly one descendant of the checked parent to the expected ref. */
export async function publishConditionalGitlabCommit(
  request: ConditionalExport
): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "branchforge-export-")).catch(
    (cause: unknown) => {
      throw new GitLabPushNotSentError("Could not prepare Git export", {
        cause,
      });
    }
  );
  try {
    const ref = `refs/heads/${request.branch}`;
    const guardRef = publicationGuardRef(request.guard);
    let prepared;
    try {
      await initExportRepository(directory, request.parent);
      await checkedGit(directory, ["check-ref-format", ref]);
      const remote = await prepareGitRemote(request);
      await checkedGit(
        directory,
        [
          "fetch",
          "--quiet",
          "--depth=1",
          "--no-tags",
          "--no-recurse-submodules",
          remote.url,
          request.parent,
        ],
        undefined,
        remote.config
      );
      const author = await readCommitAuthor(
        request.repository.gitlabOrigin,
        remote.token
      );
      const commit = await buildGitExportCommit(
        directory,
        request.parent,
        request.message,
        request.actions,
        author
      );
      // Resolve the canonical path again by project ID immediately before publication.
      const currentRemote = await prepareGitRemote(request);
      if (
        currentRemote.url !== remote.url ||
        currentRemote.token !== remote.token
      )
        throw new Error("GitLab project path or credentials changed");
      prepared = { ...currentRemote, commit };
    } catch (cause) {
      throw new GitLabPushNotSentError("Could not prepare Git export", {
        cause,
      });
    }

    const result = await runGit(
      directory,
      [
        "push",
        "--atomic",
        "--no-thin",
        "--porcelain",
        "--no-follow-tags",
        "--no-verify",
        `--force-with-lease=${ref}:${request.branchExisted ? request.parent : ""}`,
        `--force-with-lease=${guardRef}:${request.guard.revision}`,
        prepared.url,
        `${prepared.commit}:${ref}`,
        `:${guardRef}`,
      ],
      undefined,
      prepared.config
    );
    const status = pushStatus(result, ref);
    const guardStatus = pushStatus(result, guardRef);
    if (
      result.ok &&
      (status?.[0] === " " || status?.[0] === "*") &&
      guardStatus?.[0] === "-"
    ) {
      return prepared.commit;
    }
    if (result.exitCode === 1 && status?.[0] === "!") {
      if (isRefTransactionRejection(status[2] ?? "")) {
        throw new GitLabRefChangedError(
          "GitLab target branch changed before publication"
        );
      }
      if (status[2] === "[remote rejected] (pre-receive hook declined)") {
        throw new GitLabPushRejectedError(GITLAB_EXPORT_HOOK_REJECTED);
      }
      if (/^\[(?:remote )?rejected\]/.test(status[2] ?? "")) {
        throw new GitLabPushRejectedError(
          "GitLab rejected the reviewed commit"
        );
      }
    }
    throw new Error(
      "GitLab did not confirm publication of the reviewed commit"
    );
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
