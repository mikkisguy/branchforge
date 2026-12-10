import type { GitlabExportAttemptSnapshot } from "../../db/schema/index.js";
import { calculateContentHash } from "../../lib/hash.js";
import { collectGlobalDeclarationLines } from "../rpy-statements.service.js";
import {
  getFileContentWithMetadata,
  listExportRpyFiles,
} from "./gitlab-repository.service.js";
import type { GitlabRepositoryIdentity } from "./gitlab-repository.service.js";

type Dependencies = NonNullable<GitlabExportAttemptSnapshot["declarations"]>;

/** Record declaration statements, including continuations, without hashing unrelated lines. */
export function declarationFingerprint(
  content: string,
  keys: ReadonlySet<string>
): string {
  const source = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = source.split("\n");
  const declarations = [];
  for (const [start, key] of collectGlobalDeclarationLines(source)) {
    if (!keys.has(key)) continue;
    const statement: string[] = [];
    let depth = 0;
    let quote = "";
    for (let end = start; end < lines.length; end += 1) {
      const line = lines[end];
      const continuedString = quote !== "";
      let comment = line.length;
      for (let i = 0; i < line.length; i += 1) {
        const character = line[i];
        if (quote) {
          if (character === "\\") i += 1;
          else if (line.startsWith(quote, i)) {
            i += quote.length - 1;
            quote = "";
          }
        } else if (character === "#") {
          comment = i;
          break;
        } else if (character === '"' || character === "'") {
          quote = line.startsWith(character.repeat(3), i)
            ? character.repeat(3)
            : character;
          i += quote.length - 1;
        } else if ("([{".includes(character)) depth += 1;
        else if (")]}".includes(character)) depth -= 1;
      }
      const code = line.slice(0, comment);
      if (continuedString || quote || code.trim())
        statement.push(quote ? code : code.trimEnd());
      if (!quote && depth <= 0 && !code.trimEnd().endsWith("\\")) break;
    }
    declarations.push([key, statement.join("\n").trimStart()]);
  }
  return calculateContentHash(JSON.stringify(declarations));
}

export async function readRemoteDeclarations(
  projectId: string,
  userId: string,
  repository: GitlabRepositoryIdentity,
  revision: string,
  paths: readonly string[],
  keys: readonly string[]
): Promise<Dependencies["files"]> {
  const files: Dependencies["files"] = [];
  const relevant = new Set(keys);
  for (let i = 0; i < paths.length; i += 5) {
    const batch = await Promise.all(
      paths.slice(i, i + 5).map(async (path) => {
        const { content } = await getFileContentWithMetadata(
          projectId,
          userId,
          path,
          revision,
          undefined,
          repository
        );
        return {
          path,
          hash: declarationFingerprint(content ?? "", relevant),
        };
      })
    );
    files.push(...batch);
  }
  return files;
}

export async function matchesRemoteDeclarations(
  projectId: string,
  userId: string,
  repository: GitlabRepositoryIdentity,
  revision: string,
  expected: Dependencies | undefined
): Promise<boolean> {
  if (!expected?.files.length) return true;
  const actual = await readRemoteDeclarations(
    projectId,
    userId,
    repository,
    revision,
    expected.files.map(({ path }) => path),
    expected.keys
  );
  return actual.every(({ hash }, index) => hash === expected.files[index].hash);
}

/** Search scripts that will survive the reviewed actions and are unknown locally. */
export async function findUntrackedDeclarationConflict(
  projectId: string,
  userId: string,
  repository: GitlabRepositoryIdentity,
  revision: string,
  dependencies: Dependencies | undefined
): Promise<string | undefined> {
  if (!dependencies?.keys.length || !dependencies.excludedRemotePaths) return;
  const keys = new Set(dependencies.keys);
  const excluded = new Set(dependencies.excludedRemotePaths);
  const paths = (
    await listExportRpyFiles(projectId, userId, repository, revision)
  )
    .map(({ path }) => path)
    .filter((path) => !excluded.has(path))
    .sort();
  for (let i = 0; i < paths.length; i += 5) {
    const matches = await Promise.all(
      paths.slice(i, i + 5).map(async (path) => {
        const { content } = await getFileContentWithMetadata(
          projectId,
          userId,
          path,
          revision,
          undefined,
          repository
        );
        if (content === null) {
          throw new Error("A listed GitLab script could not be read");
        }
        for (const key of collectGlobalDeclarationLines(content).values()) {
          if (keys.has(key)) return path;
        }
      })
    );
    const conflict = matches.find((path) => path !== undefined);
    if (conflict !== undefined) return conflict;
  }
}
