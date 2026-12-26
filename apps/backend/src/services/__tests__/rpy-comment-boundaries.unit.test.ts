import { describe, expect, it } from "vitest";
import {
  addLabelToRPYContent,
  removeLabelFromRPYContent,
} from "../rpy/label-management.js";
import { extractChoices, parseRPYFileWithLabels } from "../rpy/parser.js";
import { convertToBranchForgeFormatFromLabels } from "../rpy/export-generator.js";
import { collectMenuUpdates } from "../rpy/menu-edits.js";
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

it("removes a label before a large comment footer without overflowing the call stack", () => {
  const footer = "# Header\n" + "#\n".repeat(200_000) + "# End\n";
  expect(
    removeLabelFromRPYContent("label start:\n    pass\n" + footer, "start")
  ).toBe(footer);
});

it("extracts mixed-quote choices and jumps across comments", () => {
  expect(
    extractChoices(
      "label start:\n    menu:\n# caption\n        \"A\":\n# first\n            jump a\n# between\n        'B':\n# second\n            jump b\n"
    )
  ).toEqual([
    { label: "A", target: "a", parentLabel: "start" },
    { label: "B", target: "b", parentLabel: "start" },
  ]);
});

describe("nested menu ownership", () => {
  const originalContent = [
    "label start:",
    "    menu:",
    '        "A":',
    "# Within the first choice",
    "            menu:",
    '                "X":',
    "                    jump inner",
    "# Back to the outer menu",
    '        "B":',
    "            jump outer",
    "    menu:",
    '        "C":',
    "            pass",
    "",
  ].join("\n");
  const parsed = parseRPYFileWithLabels(originalContent);
  const scene = convertToBranchForgeFormatFromLabels(
    parsed,
    "start",
    originalContent
  );
  const menus = scene.entries
    .filter((entry) => entry.type === "MENU")
    .map((entry) => entry.menuOptions ?? []);

  it("imports each option exactly once in its own menu", () => {
    expect(menus.map((menu) => menu.map((option) => option.label))).toEqual([
      ["A", "B"],
      ["X"],
      ["C"],
    ]);
    expect(parsed.labels[0].choices).toHaveLength(4);
  });

  it.each(["B", "X", "C"])(
    "updates only %s through the imported menus",
    (choice) => {
      const edited = menus.map((menu) =>
        menu.map(({ label }) => ({
          label: label === choice ? "Edited" : label,
        }))
      );
      expect(
        reconstructRPYFile({
          originalContent,
          updatedDialogue: new Map([["start", []]]),
          updatedMenuChoices: new Map([["start", edited]]),
        })
      ).toBe(originalContent.replace('"' + choice + '":', '"Edited":'));
    }
  );

  it("rejects legacy duplicated child choices instead of writing to a different menu", () => {
    const legacy = [["A", "X", "Edited B"], ["X"], ["C"]].map((menu) =>
      menu.map((label) => ({ label }))
    );
    expect(() =>
      reconstructRPYFile({
        originalContent,
        updatedDialogue: new Map(),
        updatedMenuChoices: new Map([["start", legacy]]),
      })
    ).toThrow(/sync/i);
  });
});

describe("Write Mode menu edits against previously imported rows", () => {
  const originalContent = [
    "label start:",
    '    "Before"',
    "    menu:",
    "# Omitted by the old import",
    "        'A':",
    "            jump route_a",
    "    menu:",
    '        "B": # Keep this',
    "            jump route_b",
    "",
  ].join("\n");
  const row = (label: string, targetLabelName: string) => ({
    id: label,
    contentType: "MENU",
    menuOptions: [
      {
        label,
        targetLabelName,
        targetLabelId: "00000000-0000-4000-8000-000000000001",
      },
    ],
  });
  const a = row("A", "route_a");
  const b = row("B", "route_b");
  function save(rows: (typeof a)[], label: string) {
    return reconstructRPYFile({
      originalContent,
      updatedDialogue: new Map([["start", [{ speaker: null, text: "After" }]]]),
      updatedMenuChoices: collectMenuUpdates("start", rows, [
        { lineId: b.id, menuOptions: [{ ...b.menuOptions[0], label }] },
      ]),
    });
  }

  it("does not apply B to A on a prose save that resubmits an unchanged legacy row", () => {
    expect(save([b], "B")).toBe(originalContent.replace("Before", "After"));
  });

  it("rejects edits against incomplete or mismatched prior rows", () => {
    expect(() => save([b], "Edited")).toThrow(/sync/i);
    expect(() => save([row("Old A", "route_a"), b], "Edited")).toThrow(/sync/i);
    expect(() => save([row("A", "route_b"), b], "Edited")).toThrow(/sync/i);
  });

  it("maps a partial submission by row ID and preserves source comments, quotes and destinations", () => {
    const saved = save([a, b], 'Say "yes"');
    expect(
      parseRPYFileWithLabels(saved).labels[0].menus[1].options[0].label
    ).toBe('Say "yes"');
    expect(saved).toBe(
      originalContent
        .replace("Before", "After")
        .replace('"B":', '"Say \\"yes\\"":')
    );
  });
});

it("keeps a conditional choice and its neighbour distinct when editing either", () => {
  const originalContent = [
    "label start:",
    "    menu:",
    '        "A" if ready and mood == "happy": # Keep condition',
    "            jump route_a",
    '        "B":',
    "            jump route_b",
  ].join("\n");
  const parsed = parseRPYFileWithLabels(originalContent);
  const scene = convertToBranchForgeFormatFromLabels(
    parsed,
    "start",
    originalContent
  );
  const menu = scene.entries.find(
    (entry) => entry.type === "MENU"
  )!.menuOptions!;
  expect(menu).toMatchObject([
    { label: "A", condition: 'if ready and mood == "happy"' },
    { label: "B" },
  ]);
  for (const choice of ["A", "B"]) {
    const edits = menu.map((option) => ({
      ...option,
      label: option.label === choice ? "Edited" : option.label,
    }));
    expect(
      reconstructRPYFile({
        originalContent,
        updatedDialogue: new Map(),
        updatedMenuChoices: new Map([["start", [edits]]]),
      })
    ).toBe(originalContent.replace('"' + choice + '"', '"Edited"'));
  }
});
