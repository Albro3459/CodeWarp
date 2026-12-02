#!/usr/bin/env node
// Puts CodeWarp's translations back into T3's catalogs after an import regenerates them. The
// catalogs key each string by a hash of its English source, and `i18n:generate` fills keys it has no
// translation for with English. For each key that is English now but was translated at <ref>, this
// copies the translation from <ref>. Translations upstream already has stay as they are.
//   node scripts/restore-translations.mjs <ref>
// <ref> is the commit before the import, such as HEAD while the import's merge is still uncommitted
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

const CATALOG_DIRS = ["t3code/apps/web/src/i18n/translations", "t3code/apps/mobile/src/i18n/translations"];

const root = path.resolve(import.meta.dirname, "..");
const ref = process.argv[2];
if (!ref || process.argv.length > 3) {
  console.error("usage: node scripts/restore-translations.mjs <ref>");
  process.exit(1);
}

/** The catalog's text at <ref>, or null when it didn't exist there */
function textAt(file) {
  try {
    return execFileSync("git", ["show", `${ref}:${file}`], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

/** Where each top-level value starts and ends in a catalog's text, so one value can be swapped
 * without reformatting the rest of the file */
function valueSpans(text) {
  const spans = new Map();
  let i = 0;
  const skipSpace = () => {
    while (/\s/.test(text[i])) i++;
  };
  const skipString = () => {
    i++;
    while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    i++;
  };
  const skipValue = () => {
    if (text[i] === '"') return skipString();
    if (text[i] !== "{" && text[i] !== "[") {
      while (i < text.length && !/[,}\]\s]/.test(text[i])) i++;
      return;
    }
    let depth = 0;
    do {
      if (text[i] === '"') {
        skipString();
        continue;
      }
      if (text[i] === "{" || text[i] === "[") depth++;
      if (text[i] === "}" || text[i] === "]") depth--;
      i++;
    } while (depth > 0);
  };
  skipSpace();
  i++; // {
  for (skipSpace(); text[i] !== "}"; skipSpace()) {
    const keyStart = i;
    skipString();
    const key = JSON.parse(text.slice(keyStart, i));
    skipSpace();
    i++; // :
    skipSpace();
    const start = i;
    skipValue();
    spans.set(key, [start, i]);
    skipSpace();
    if (text[i] === ",") i++;
  }
  return spans;
}

let total = 0;
for (const dir of CATALOG_DIRS) {
  const english = JSON.parse(fs.readFileSync(path.join(root, dir, "en.json"), "utf8"));
  for (const name of fs.readdirSync(path.join(root, dir)).sort()) {
    if (!name.endsWith(".json") || name === "en.json") continue;
    const file = path.join(dir, name);
    const previousText = textAt(file);
    if (previousText === null) continue;
    const previous = JSON.parse(previousText);
    let text = fs.readFileSync(path.join(root, file), "utf8");
    const catalog = JSON.parse(text);
    const restored = Object.keys(catalog).filter(
      (key) =>
        key in previous &&
        key in english &&
        isDeepStrictEqual(catalog[key], english[key]) &&
        !isDeepStrictEqual(previous[key], english[key]),
    );
    if (restored.length > 0) {
      const spans = valueSpans(text);
      const previousSpans = valueSpans(previousText);
      // From the end of the file back, so earlier offsets stay valid
      for (const key of [...restored].sort((a, b) => spans.get(b)[0] - spans.get(a)[0])) {
        const [start, end] = spans.get(key);
        const [previousStart, previousEnd] = previousSpans.get(key);
        text = text.slice(0, start) + previousText.slice(previousStart, previousEnd) + text.slice(end);
        catalog[key] = previous[key];
      }
      if (!isDeepStrictEqual(JSON.parse(text), catalog)) throw new Error(`restoring ${file} went wrong`);
      fs.writeFileSync(path.join(root, file), text);
    }
    console.log(`${file}: restored ${restored.length}`);
    total += restored.length;
  }
}
console.log(`Restored ${total} translations from ${ref}`);
