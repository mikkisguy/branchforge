import { ConflictError } from "../../middleware/error-handler.middleware.js";
import type { UpdateLabelDialogueInput } from "../../lib/validation.js";
import { escapeRenpyDialogueText } from "./dialogue-string.js";
import { matchMenuChoice, parseRPYFileWithLabels } from "./parser.js";
import type {
  MenuOptionForReconstruction,
  ReconstructedFileOptions,
} from "./types.js";

function staleMenuError() {
  return new ConflictError(
    "Menu choices no longer match the script. Sync the file before editing choices."
  );
}

// Autosave submits unchanged blocks too. Preserve the locked rows' source order
// and original identities, and never replay menus just because prose changed.
export function collectMenuUpdates(
  labelName: string | null,
  existingLines: Array<{
    id: string;
    contentType: string;
    menuOptions: MenuOptionForReconstruction[] | null;
  }>,
  blocks: UpdateLabelDialogueInput["menuBlocks"]
): ReconstructedFileOptions["updatedMenuChoices"] {
  if (!blocks?.length) return;
  const submitted = new Map(
    blocks.map((block) => [block.lineId, block.menuOptions])
  );
  let changed = false;
  const menus = existingLines
    .filter((line) => line.contentType === "MENU")
    .map((line) => {
      const original = line.menuOptions ?? [];
      const updated = submitted.get(line.id) ?? original;
      if (original.length !== updated.length) throw staleMenuError();
      return original.map(({ label, targetLabelName }, i) => {
        if (updated[i].label !== label) changed = true;
        return {
          label: updated[i].label,
          previousLabel: label,
          targetLabelName,
        };
      });
    });
  if (!changed) return;
  if (!labelName) throw staleMenuError();
  return new Map([[labelName, menus]]);
}

// Use the same option locations as import. A positional cursor over menu:
// keywords cannot identify choices after a nested menu or an omitted block.
export function planMenuEdits(
  source: string,
  lines: string[],
  updates: ReconstructedFileOptions["updatedMenuChoices"]
): Map<number, string> {
  const edits = new Map<number, string>();
  if (!updates?.size) return edits;
  const { labels } = parseRPYFileWithLabels(source);
  for (const [name, blocks] of updates) {
    const matches = labels.filter((label) => label.label === name);
    if (matches.length !== 1 || matches[0].menus.length !== blocks.length) {
      throw staleMenuError();
    }
    matches[0].menus.forEach(({ options }, block) => {
      if (options.length !== blocks[block].length) throw staleMenuError();
      options.forEach(({ label, target, lineNumber }, index) => {
        const update = blocks[block][index];
        if (
          (update.previousLabel !== undefined &&
            update.previousLabel !== label) ||
          (update.targetLabelName !== undefined &&
            update.targetLabelName !== (target ?? ""))
        ) {
          throw staleMenuError();
        }
        if (update.label === label) return;

        // Only replace the choice text. Keep indentation, suffix and comments.
        const line = lineNumber - 1;
        const match = matchMenuChoice(lines[line]);
        if (!match) throw staleMenuError();
        edits.set(
          line,
          match.indent +
            '"' +
            escapeRenpyDialogueText(update.label) +
            '"' +
            match.suffix
        );
      });
    });
  }
  return edits;
}
