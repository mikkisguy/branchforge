import { describe, expect, it } from "vitest";
import { addLabelToRPYContent } from "../rpy/label-management.js";
import { reconstructRPYFile } from "../rpy/reconstruction.js";

describe("first dialogue in a placeholder label", () => {
  const updatedDialogue = new Map([
    [
      "new_scene",
      [
        { speaker: null, text: "First narration" },
        { speaker: "alice", text: "First dialogue" },
      ],
    ],
  ]);

  it.each([null, "first"])(
    "replaces a newly created label's pass (after %s)",
    (afterLabel) => {
      const source = 'label first:\n    "Before"\n\nlabel last:\n    return\n';
      const created = addLabelToRPYContent(source, "new_scene", afterLabel);
      expect(created).toContain("label new_scene:\n    pass");
      const result = reconstructRPYFile({
        originalContent: created,
        updatedDialogue,
      });
      expect(result).toBe(
        created.replace(
          "    pass",
          '    "First narration"\n    alice "First dialogue"'
        )
      );
      expect(
        reconstructRPYFile({ originalContent: result, updatedDialogue })
      ).toBe(result);
    }
  );

  it.each([null, "alice"])(
    "replaces pass at EOF without a newline for speaker %s",
    (speaker) => {
      const updates = new Map([["new_scene", [{ speaker, text: "Hello" }]]]);
      expect(
        reconstructRPYFile({
          originalContent: "label new_scene:\n    pass",
          updatedDialogue: updates,
        })
      ).toBe(`label new_scene:\n    ${speaker ? `${speaker} ` : ""}"Hello"`);
    }
  );

  it.each(["    ", "  ", "\t"])(
    "replaces pass in position using indentation %j and preserves comments",
    (indent) => {
      const source = `label new_scene:\n${indent}# Before\n\n${indent}pass\n${indent}# After\n\nscreen overlay():\n    pass\n\ninit 10:\n    pass\n\nlabel other:\n    pass\n`;
      expect(
        reconstructRPYFile({ originalContent: source, updatedDialogue })
      ).toBe(
        source.replace(
          `${indent}pass`,
          `${indent}"First narration"\n${indent}alice "First dialogue"`
        )
      );
    }
  );

  it("retains the placeholder on an empty update or an untargeted save", () => {
    const source = "label new_scene:\n    # Empty\n    pass\n";
    for (const updates of [new Map(), new Map([["new_scene", []]])]) {
      expect(
        reconstructRPYFile({
          originalContent: source,
          updatedDialogue: updates,
        })
      ).toBe(source);
    }
  });

  it.each([
    "    if ready:\n        pass",
    '    menu:\n        "Continue":\n            pass',
    "    python:\n        pass",
    "    pass\n    show alice",
    "    pass\n    pass",
    "    pass # Authored comment",
    "    pass\n    return",
    "    pass\n    jump ending",
    "    pass\n    call helper",
  ])("preserves authored pass in %j", (body) => {
    const source = `label new_scene:\n${body}\n`;
    const result = reconstructRPYFile({
      originalContent: source,
      updatedDialogue,
    });
    const dialogue = '    "First narration"\n    alice "First dialogue"';
    const exit = body.match(/ {4}(?:return|jump ending|call helper)$/)?.[0];
    const expected = exit
      ? `label new_scene:\n${body.slice(0, -exit.length)}${dialogue}\n${exit}\n`
      : `${source}\n${dialogue}`;
    expect(result).toBe(expected);
  });

  it("keeps a second same-name placeholder when inserts are already consumed", () => {
    const source = "label new_scene:\n    pass\n\nlabel new_scene:\n    pass\n";
    expect(
      reconstructRPYFile({ originalContent: source, updatedDialogue })
    ).toBe(
      'label new_scene:\n    "First narration"\n    alice "First dialogue"\n\nlabel new_scene:\n    pass\n'
    );
  });

  it("retains pass in a label that already contains dialogue", () => {
    const source = 'label new_scene:\n    pass\n    "First narration"\n';
    expect(
      reconstructRPYFile({ originalContent: source, updatedDialogue })
    ).toBe(
      'label new_scene:\n    pass\n    "First narration"\n    alice "First dialogue"\n'
    );
  });

  it.each(["    ", "  ", "\t"])(
    "restores the placeholder after deleting all dialogue with indent %j",
    (indent) => {
      for (const suffix of [
        "",
        "\n\nlabel next:\n    return\n",
        "\n\nscreen overlay():\n    pass\n",
      ]) {
        const originalContent = `label new_scene:\n${indent}# Before\n${indent}pass\n# After${suffix}`;
        const populated = reconstructRPYFile({
          originalContent,
          updatedDialogue,
        });
        const emptied = reconstructRPYFile({
          originalContent: populated,
          updatedDialogue: new Map([["new_scene", []]]),
        });
        // Both inserted dialogue lines are removed, leaving one neutral suite.
        expect(emptied).toBe(originalContent);
        expect(
          reconstructRPYFile({
            originalContent: emptied,
            updatedDialogue: new Map([["new_scene", []]]),
          })
        ).toBe(emptied);
        expect(
          reconstructRPYFile({ originalContent: emptied, updatedDialogue })
        ).toBe(populated);
      }
    }
  );

  it.each(["return", "jump ending", "call helper"])(
    "preserves authored pass and %s across a column-zero comment",
    (exit) => {
      const originalContent = `label new_scene:\n    pass\n# Authored comment\n    ${exit}\n`;
      expect(reconstructRPYFile({ originalContent, updatedDialogue })).toBe(
        `label new_scene:\n    pass\n# Authored comment\n    "First narration"\n    alice "First dialogue"\n    ${exit}\n`
      );
    }
  );

  it.each(["return", "jump ending", "call helper", "show alice", "pass"])(
    "does not add a placeholder when %s survives dialogue deletion",
    (statement) => {
      const originalContent = `label new_scene:\n    "Delete me"\n# Keep comment\n    ${statement}\n`;
      expect(
        reconstructRPYFile({
          originalContent,
          updatedDialogue: new Map([["new_scene", []]]),
        })
      ).toBe(`label new_scene:\n# Keep comment\n    ${statement}\n`);
    }
  );

  it("restores a single narration's suite at EOF without a newline", () => {
    expect(
      reconstructRPYFile({
        originalContent: 'label new_scene:\n  "Delete me"',
        updatedDialogue: new Map([["new_scene", []]]),
      })
    ).toBe("label new_scene:\n  pass");
  });

  it("keeps menu inserts outside the menu across a column-zero comment", () => {
    const originalContent =
      'label new_scene:\n    menu:\n        "Title"\n# Menu comment\n        "Continue":\n            pass\n    return\n';
    expect(
      reconstructRPYFile({
        originalContent,
        updatedDialogue: new Map([
          [
            "new_scene",
            [
              { speaker: null, text: "Title" },
              { speaker: null, text: "After menu" },
            ],
          ],
        ]),
      })
    ).toBe(
      originalContent.replace("    return", '    "After menu"\n    return')
    );
  });
});
