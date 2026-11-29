import type { GitlabExportAttemptSnapshot } from "../../db/schema/index.js";
import { RepositoryNotLinkedError } from "../../middleware/error-handler.middleware.js";
import { GitLabRepositoryChangedError } from "./gitlab-error.helpers.js";
import { fetchWithTimeout } from "./gitlab-api.client.js";
import { getDecryptedToken } from "./gitlab-integration.service.js";
import {
  assertGitlabRepositoryIdentity,
  getGitlabProject,
  getRepositoryLink,
} from "./gitlab-repository.service.js";
import type { GitlabRepositoryIdentity } from "./gitlab-repository.service.js";

export type PublicationGuard = NonNullable<
  GitlabExportAttemptSnapshot["guard"]
>;

export class GitLabGuardRejectedError extends Error {}

export function publicationGuardRef(guard: PublicationGuard): string {
  if (
    !/^branchforge-export-guard-[a-f0-9-]{36}$/.test(guard.name) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(guard.revision)
  ) {
    throw new Error("Invalid GitLab export guard name");
  }
  return `refs/tags/${guard.name}`;
}

async function guardRequest(
  projectId: string,
  userId: string,
  repository: GitlabRepositoryIdentity,
  guard: PublicationGuard,
  create: boolean
): Promise<Response> {
  publicationGuardRef(guard);
  const link = await getRepositoryLink(projectId);
  if (!link) throw new RepositoryNotLinkedError();
  assertGitlabRepositoryIdentity(repository, link);

  const base = `/api/v4/projects/${repository.gitlabProjectId}/repository/tags`;
  const path = create ? base : `${base}/${encodeURIComponent(guard.name)}`;
  const token = await getDecryptedToken(userId);
  return fetchWithTimeout(new URL(path, repository.gitlabOrigin).href, {
    method: create ? "POST" : "GET",
    redirect: "manual",
    headers: { "PRIVATE-TOKEN": token, "Content-Type": "application/json" },
    ...(create
      ? { body: JSON.stringify({ tag_name: guard.name, ref: guard.revision }) }
      : {}),
  });
}

async function verifyGuardReceipt(
  response: Response,
  guard: PublicationGuard
): Promise<void> {
  const tag = (await response.json()) as {
    name?: string;
    commit?: { id?: string };
  };
  if (tag.name !== guard.name || tag.commit?.id !== guard.revision) {
    throw new Error("GitLab export guard does not match the saved attempt");
  }
}

/** Create the ref through the stable project ID before using it in a Git push. */
export async function createPublicationGuard(
  projectId: string,
  userId: string,
  repository: GitlabRepositoryIdentity,
  guard: PublicationGuard
): Promise<void> {
  const response = await guardRequest(
    projectId,
    userId,
    repository,
    guard,
    true
  ).catch((error: unknown) => {
    if (
      error instanceof RepositoryNotLinkedError ||
      error instanceof GitLabRepositoryChangedError
    )
      throw new GitLabGuardRejectedError(
        "GitLab project changed before guard creation",
        { cause: error }
      );
    throw error;
  });
  if (!response.ok) {
    if (
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 408
    ) {
      throw new GitLabGuardRejectedError("GitLab rejected the export guard");
    }
    throw new Error("GitLab did not confirm creation of the export guard");
  }
  await verifyGuardReceipt(response, guard);
}

export async function publicationGuardExists(
  projectId: string,
  userId: string,
  repository: GitlabRepositoryIdentity,
  guard: PublicationGuard
): Promise<boolean> {
  const response = await guardRequest(
    projectId,
    userId,
    repository,
    guard,
    false
  );
  if (response.status === 404) {
    const project = await getGitlabProject(
      userId,
      repository.gitlabProjectId,
      repository.gitlabOrigin
    );
    if (project?.id !== repository.gitlabProjectId)
      throw new Error(
        "GitLab did not confirm access to the guard's repository"
      );
    return false;
  }
  if (!response.ok)
    throw new Error("GitLab did not confirm the export guard state");
  await verifyGuardReceipt(response, guard);
  return true;
}
