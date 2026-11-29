import { compileMessageOrThrow } from "@lingui/message-utils/compileMessage";
import { expect, it } from "vitest";
import { createI18nRuntime } from "./runtime.js";

it("uses the active plural rules and preserves literal values across cached locale switches", async () => {
  const cases = ["en", "ru", "ja"] as const;
  const messages = { category: compileMessageOrThrow(
    "{n, plural, one {one} few {few} many {many} other {other}} {label}",
  ) };
  const runtime = createI18nRuntime({
    english: { messages },
    preferences: ["und", "RU_ru"],
    storage: { getLocale: () => "unsupported", setLocale: () => {} },
    loadLocale: async () => ({ messages }),
  });
  await runtime.initialize();
  expect(runtime.i18n.locale).toBe("ru");
  let seed = 0x1a2b3c;
  for (const locale of ["ru", ...cases, ...cases] as const) {
    await runtime.selectLocale(locale);
    const rules = new Intl.PluralRules(locale);
    for (const n of [0, 1, 2, 5, 11, 21, 22, -1, 1.5]) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const label = String.raw`\u` + (seed & 0xffff).toString(16).padStart(4, "0");
      expect(runtime.i18n.t("category", { n, label })).toBe(`${rules.select(n)} ${label}`);
    }
    expect(runtime.i18n._({ id: "absent-key", message: "Unavailable" })).toBe("Unavailable");
  }
});
