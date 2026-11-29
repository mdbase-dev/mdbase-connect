import { describe, it, expect } from "vitest";
import { compileMessageOrThrow } from "@lingui/message-utils/compileMessage";
import { i18n as globalI18n, setupI18n } from "@lingui/core";
import { createI18nRuntime, negotiateLocale, formatters, locales, mergeCatalogues } from "./runtime.js";
import { loadCodeMirrorPhrases, englishCodeMirrorPhrases } from "./codemirror.js";
const catalogue = (text: string) => ({ messages: { greeting: compileMessageOrThrow(text) } });
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};
describe("real Lingui runtime", () => {
  it("renders English synchronously without loading, then negotiates and changes html", async () => {
    let loads = 0;
    const runtime = createI18nRuntime({ english: catalogue("Hello {name}"),
      preferences: ["xx", "fr-CA"], loadLocale: async () => { loads++; return catalogue("Bonjour {name}"); }, document });
    expect(runtime.i18n._("greeting", { name: "Ada" })).toBe("Hello Ada");
    expect(loads).toBe(0);
    expect(document.documentElement.lang).toBe("en");
    await runtime.initialize();
    expect(runtime.i18n._("greeting", { name: "Ada" })).toBe("Bonjour Ada");
    expect(document.documentElement.lang).toBe("fr");
    expect(document.documentElement.dir).toBe("ltr");
    await runtime.initialize();
    expect(loads).toBe(1);
  });
  it("accepts the global singleton so non-React core helpers follow provider activation", async () => {
    const helper = () => globalI18n._("greeting", { name: "Ada" });
    const runtime = createI18nRuntime({ i18n: globalI18n, english: catalogue("Hello {name}"),
      preferences: ["fr"], loadLocale: async () => catalogue("Bonjour {name}") });
    expect(runtime.i18n).toBe(globalI18n);
    expect(helper()).toBe("Hello Ada");
    await runtime.initialize();
    expect(helper()).toBe("Bonjour Ada");
    await runtime.selectLocale("en");
    expect(helper()).toBe("Hello Ada");
  });
  it("explicit locale beats browser and persists only successful choices", async () => {
    let saved = "fr";
    const runtime = createI18nRuntime({ english: catalogue("Hello"), preferences: ["de"],
      storage: { getLocale: () => saved, setLocale: (locale) => { saved = locale; } },
      loadLocale: async (locale) => { if (locale === "de") throw new Error("chunk unavailable"); return catalogue("Bonjour"); } });
    await runtime.initialize();
    expect(runtime.i18n.locale).toBe("fr");
    await expect(runtime.selectLocale("de")).rejects.toThrow("chunk unavailable");
    expect(runtime.i18n.locale).toBe("fr");
    expect(saved).toBe("fr");
    await runtime.selectLocale("en");
    expect(saved).toBe("en");
  });
  it("late download and delayed startup cannot overwrite a newer choice", async () => {
    const french = deferred<ReturnType<typeof catalogue>>();
    const stored = deferred<string>();
    const runtime = createI18nRuntime({ english: catalogue("Hello"),
      storage: { getLocale: () => stored.promise, setLocale: () => {} },
      loadLocale: () => french.promise });
    const initialization = runtime.initialize();
    const first = runtime.selectLocale("fr");
    await runtime.selectLocale("en");
    french.resolve(catalogue("Bonjour"));
    stored.resolve("fr");
    await Promise.all([initialization, first]);
    expect(runtime.i18n.locale).toBe("en");
  });
  it("serializes asynchronous persistence so the latest choice remains stored", async () => {
    const firstWrite = deferred<void>();
    let saved = "en";
    const runtime = createI18nRuntime({ english: catalogue("Hello"), loadLocale: async () => catalogue("Bonjour"),
      storage: { getLocale: () => saved, setLocale: async (locale) => {
        if (locale === "fr") await firstWrite.promise;
        saved = locale;
      } } });
    const french = runtime.selectLocale("fr");
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    const english = runtime.selectLocale("en");
    firstWrite.resolve();
    await Promise.all([french, english]);
    expect(saved).toBe("en");
  });
  it("falls back on invalid persisted and OS locales", async () => {
    expect(negotiateLocale(["xx", "pt_BR"])).toBe("pt");
    expect(negotiateLocale(["xx", "zh-Hans-CN"])).toBe("zh");
    expect(negotiateLocale(["xx"])).toBe("en");
    const runtime = createI18nRuntime({ english: catalogue("Hello"), preferences: ["xx"],
      loadLocale: async () => { throw new Error("must not load"); },
      storage: { getLocale: () => "bad", setLocale: () => {} } });
    await runtime.initialize();
    expect(runtime.i18n.locale).toBe("en");
  });
  it("negotiates Italian OS variants and restores a persisted choice over browser preferences", async () => {
    expect(negotiateLocale(["xx", "it-IT"])).toBe("it");
    expect(negotiateLocale(["it_CH"])).toBe("it");
    let saved: string | null = null;
    const runtime = createI18nRuntime({ english: catalogue("Hello"), preferences: ["it-IT"],
      storage: { getLocale: () => saved, setLocale: (locale) => { saved = locale; } },
      loadLocale: async () => catalogue("Ciao") });
    await runtime.initialize();
    expect(runtime.i18n.locale).toBe("it");
    expect(runtime.i18n._("greeting")).toBe("Ciao");
    await runtime.selectLocale("it");
    expect(saved).toBe("it");
    const restarted = createI18nRuntime({ english: catalogue("Hello"), preferences: ["de-DE"],
      storage: { getLocale: () => saved, setLocale: () => {} },
      loadLocale: async () => catalogue("Ciao") });
    await restarted.initialize();
    expect(restarted.i18n.locale).toBe("it");
    expect(formatters("it").number(1234.5)).toBe(new Intl.NumberFormat("it-IT").format(1234.5));
  });
  it("formats pt as Brazilian Portuguese without changing values", () => {
    expect(formatters("pt").number(1234.5)).toBe(new Intl.NumberFormat("pt-BR").format(1234.5));
    expect(formatters("fr").relativeTime(-1, "day")).toContain("jour");
    expect(formatters("ja").date(new Date("2026-01-02T12:00:00Z"), { timeZone: "UTC", year: "numeric" })).toContain("2026");
  });
});
describe("user values render literally", () => {
  const raw = String.raw`C:\x41dir\u0042 a\\b \u005c`;
  const messages = (path: string) => ({ messages: {
    path: compileMessageOrThrow(path),
    files: compileMessageOrThrow("{count, plural, one {# file in {dir}} other {# files in {dir}}}"),
    kind: compileMessageOrThrow("{kind, select, folder {Folder {dir}} other {Item {dir}}}"),
    escaped: compileMessageOrThrow(String.raw`Tab\u0041 {dir}`),
  } });
  it("encodes backslashes for both call forms and t without mutating caller values", async () => {
    const runtime = createI18nRuntime({ english: messages("Open {dir}"), preferences: ["it"],
      loadLocale: async () => messages("Apri {dir}") });
    const values = { dir: raw };
    const { i18n } = runtime;
    expect(i18n._("path", values)).toBe(`Open ${raw}`);
    expect(i18n._({ id: "path", values })).toBe(`Open ${raw}`);
    expect(i18n._({ id: "path" }, values)).toBe(`Open ${raw}`);
    expect(i18n.t({ id: "path", values })).toBe(`Open ${raw}`);
    expect(i18n.t("path", values)).toBe(`Open ${raw}`);
    expect(values).toEqual({ dir: raw });
    await runtime.initialize();
    expect(i18n._("path", values)).toBe(`Apri ${raw}`);
    expect(i18n.t({ id: "path", values })).toBe(`Apri ${raw}`);
  });
  it("keeps non-string values, plural, select and authored escapes unchanged", () => {
    const { i18n } = createI18nRuntime({ english: messages("Open {dir}"), loadLocale: async () => messages("") });
    const date = new Date(0);
    expect(i18n._("path", { dir: 3 })).toBe("Open 3");
    expect(i18n._("path", { dir: date })).toBe(`Open ${String(date)}`);
    expect(i18n._("files", { count: 1, dir: raw })).toBe(`1 file in ${raw}`);
    expect(i18n._("files", { count: 2, dir: raw })).toBe(`2 files in ${raw}`);
    expect(i18n._("kind", { kind: "folder", dir: raw })).toBe(`Folder ${raw}`);
    expect(i18n._("kind", { kind: "file", dir: raw })).toBe(`Item ${raw}`);
    expect(i18n._("escaped", { dir: raw })).toBe(`TabA ${raw}`);
  });
  it("escapes only the strings that need it in a shared, frozen values object", () => {
    const english = { messages: { move: compileMessageOrThrow("Move {from} to {to} ({count})") } };
    const { i18n } = createI18nRuntime({ english, loadLocale: async () => english });
    const values = Object.freeze({ from: raw, to: "Notes / Équipe", count: 0 });
    const descriptor = Object.freeze({ id: "move", values });
    const expected = `Move ${raw} to Notes / Équipe (0)`;

    expect(i18n._(descriptor)).toBe(expected);
    expect(i18n.t("move", values)).toBe(expected);
    expect(values.from).toBe(raw);
  });
  it("preserves an own __proto__ interpolation value", () => {
    const english = { messages: { path: ["Open ", ["__proto__"]] } };
    const { i18n } = createI18nRuntime({ english, loadLocale: async () => english });
    expect(i18n._("path", { ["__proto__"]: raw })).toBe(`Open ${raw}`);
  });
  it("encodes a shared instance once when several runtimes wrap it", () => {
    const shared = setupI18n();
    createI18nRuntime({ i18n: shared, english: messages("Open {dir}"), loadLocale: async () => messages("") });
    const wrapped = shared._;
    createI18nRuntime({ i18n: shared, english: messages("Open {dir}"), loadLocale: async () => messages("") });
    expect(shared._).toBe(wrapped);
    expect(shared.t).toBe(wrapped);
    expect(shared._("path", { dir: raw })).toBe(`Open ${raw}`);
  });
});
describe("library catalogue composition", () => {
  it("deduplicates identical messages and produces source-order-independent output", () => {
    const app = { messages: { z: ["Close"], shared: [["n", "plural", { one: ["# item"], other: ["# items"] }]] } };
    const library = { messages: { a: ["Open"], shared: [["n", "plural", { other: ["# items"], one: ["# item"] }]] } };
    expect(JSON.stringify(mergeCatalogues([app, library]))).toBe(JSON.stringify(mergeCatalogues([library, app])));
    expect(Object.keys(mergeCatalogues([app, library]).messages)).toHaveLength(3);
    expect(() => mergeCatalogues([app, { messages: { z: ["Shut"] } }])).toThrow("Conflicting compiled translation");
  });
  it("reports every conflicting ID and both values without last-wins overrides", () => {
    expect(() => mergeCatalogues([
      { messages: { cancel: ["Annuler"], saved: ["Enregistré"] } },
      { messages: { cancel: ["Abandonner"], saved: ["Sauvegardé"] } },
    ])).toThrow('Conflicting compiled translation for message ID: cancel — ["Annuler"] vs ["Abandonner"]\n' +
      'Conflicting compiled translation for message ID: saved — ["Enregistré"] vs ["Sauvegardé"]');
  });
  it("renders app and library English immediately, then activates all target catalogues atomically", async () => {
    const library = deferred<{ messages: object }>();
    let libraryLoads = 0;
    const runtime = createI18nRuntime({
      english: { messages: { app: "Settings" } }, preferences: ["fr"],
      loadLocale: async () => ({ messages: { app: "Paramètres" } }),
      libraries: [{ english: { messages: { library: "Theme" } },
        loadLocale: async () => { libraryLoads++; return library.promise; } }],
    });
    expect(runtime.i18n._("app")).toBe("Settings");
    expect(runtime.i18n._("library")).toBe("Theme");
    expect(libraryLoads).toBe(0);
    const activation = runtime.initialize();
    await Promise.resolve(); await Promise.resolve();
    expect(runtime.i18n.locale).toBe("en");
    library.resolve({ messages: { library: "Thème" } });
    await activation;
    expect(runtime.i18n._("app")).toBe("Paramètres");
    expect(runtime.i18n._("library")).toBe("Thème");
    expect(libraryLoads).toBe(1);
    await runtime.selectLocale("en"); await runtime.selectLocale("fr");
    expect(libraryLoads).toBe(1);
  });
  it("rejects library conflicts or failed chunks without activation or persistence", async () => {
    let saved = "en";
    const runtime = createI18nRuntime({
      english: { messages: { same: "Close" } },
      storage: { getLocale: () => saved, setLocale: (locale) => { saved = locale; } },
      loadLocale: async () => ({ messages: { same: "Fermer" } }),
      libraries: [{ english: { messages: { same: "Close" } },
        loadLocale: async (locale) => {
          if (locale === "de") throw new Error("library chunk failed");
          return { messages: { same: "Clôturer" } };
        } }],
    });
    await expect(runtime.selectLocale("fr")).rejects.toThrow("Conflicting compiled translation");
    await expect(runtime.selectLocale("de")).rejects.toThrow("library chunk failed");
    expect(runtime.i18n.locale).toBe("en");
    expect(runtime.i18n._("same")).toBe("Close");
    expect(saved).toBe("en");
  });
});
describe("CodeMirror phrases", () => {
  it("covers all locales, keeps lookup keys and dollar substitution contracts", async () => {
    const english = englishCodeMirrorPhrases;
    expect(Object.keys(english)).toHaveLength(29);
    for (const locale of locales) {
      const phrases = await loadCodeMirrorPhrases(locale);
      expect(Object.keys(phrases)).toEqual(Object.keys(english));
      for (const [key, value] of Object.entries(phrases)) {
        expect(value.trim()).not.toBe("");
        expect(value.match(/\$/g)?.length ?? 0).toBe(key.match(/\$/g)?.length ?? 0);
      }
      phrases.Find = "mutated";
      expect((await loadCodeMirrorPhrases(locale)).Find).not.toBe("mutated");
    }
  });
});
