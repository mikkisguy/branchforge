import { describe, expect, it } from "vitest";
import {
  addLabelToRPYContent,
  removeLabelFromRPYContent,
} from "../rpy/label-management.js";
import { parseRPYFileWithLabels } from "../rpy/parser.js";
import { convertToBranchForgeFormatFromLabels } from "../rpy/export-generator.js";
import { reconstructRPYFile } from "../rpy/reconstruction.js";

describe("label edits across comment-only dedents", () => {
  const body = 'label start:\n    "Before"\n# Internal comment\n\n    "After"';

  it.each([
    "\n\n# Next label\nlabel next:\n    return\n",
    "\n\n# Next screen\nscreen overlay():\n    pass\n",
  ])(
    "inserts after the whole body and before trailing comments %j",
    (suffix) => {
      expect(addLabelToRPYContent(body + suffix, "middle", "start")).toBe(
        `${body}\n\nlabel middle:\n    pass${suffix}`
      );
    }
  );

  it("retains the insertion fallback when the target extends to EOF", () => {
    const source = `${body}\n# File footer\n`;
    expect(addLabelToRPYContent(source, "middle", "start")).toBe(
      `${source}\n\nlabel middle:\n    pass`
    );
  });

  it.each([
    "\n\n# Next label\nlabel next:\n    return\n",
    "\n\n# Next screen\nscreen overlay():\n    pass\n",
    "\n\n# File footer\n",
  ])("removes the whole body and retains trailing comments %j", (suffix) => {
    const prefix = 'label previous:\n    "Keep"\n\n';
    expect(removeLabelFromRPYContent(prefix + body + suffix, "start")).toBe(
      prefix + suffix.slice(1)
    );
  });

  it("preserves a footer after removing the only label", () => {
    expect(removeLabelFromRPYContent(`${body}\n# File footer\n`, "start")).toBe(
      "# File footer\n"
    );
  });
});

describe("menu identity through parsing, conversion and reconstruction", () => {
  it.each(["# First menu comment", "    # First menu comment"])(
    "round trips both menus with %j",
    (comment) => {
      const originalContent = `label start:\n    menu:\n${comment}\n        "A":\n            pass\n    menu:\n        "B":\n            pass\n`;
      const parsed = parseRPYFileWithLabels(originalContent);
      const scene = convertToBranchForgeFormatFromLabels(
        parsed,
        "start",
        originalContent
      );
      const menuBlocks = scene.entries
        .filter((entry) => entry.type === "MENU")
        .map((entry) =>
          (entry.menuOptions ?? []).map((option) => ({ label: option.label }))
        );
      const options = {
        originalContent,
        updatedDialogue: new Map([["start", []]]),
        updatedMenuChoices: new Map([["start", menuBlocks]]),
      };
      expect(reconstructRPYFile(options)).toBe(originalContent);
      expect(
        menuBlocks.map((menu) => menu.map((option) => option.label))
      ).toEqual([["A"], ["B"]]);
      menuBlocks[1][0].label = "Edited B";
      expect(reconstructRPYFile(options)).toBe(
        originalContent.replace('"B":', '"Edited B":')
      );
    }
  );

  it("keeps choice targets and effects across comment-only dedents", () => {
    const parsed = parseRPYFileWithLabels(`label start:
    menu:
        "A":
# Choice comment
            $ affection += 2
            jump route_a
        "B":
            pass
`);
    expect(parsed.labels[0].menus[0].options[0]).toMatchObject({
      label: "A",
      target: "route_a",
      effects: { affection: 2 },
    });
  });
});
