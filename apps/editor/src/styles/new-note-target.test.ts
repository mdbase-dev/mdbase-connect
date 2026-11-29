/// <reference types="node" />
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";

it("reserves a fingertip-sized target for the New menu on mobile", () => {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(readFileSync("src/styles/responsive.css", "utf8"));
  const mobile = Array.from(sheet.cssRules).find(
    (rule): rule is CSSMediaRule => rule instanceof CSSMediaRule && rule.conditionText === "(max-width: 760px)"
  );
  const menu = document.createElement("button");
  menu.className = "new-note-type";
  const header = document.createElement("header");
  header.className = "list-header";
  header.append(menu);

  const target = document.createElement("style");
  target.textContent = Array.from(mobile!.cssRules, rule => rule.cssText).join("\n");
  document.head.append(target);
  document.body.append(header);
  try {
    expect(parseFloat(getComputedStyle(menu).minWidth)).toBeGreaterThanOrEqual(44);
    expect(parseFloat(getComputedStyle(menu).height)).toBeGreaterThanOrEqual(44);
  } finally {
    target.remove();
    header.remove();
  }
});
