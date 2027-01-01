// 検査 (src/check.mjs) が、公開してはならない状態を検出できること。検出できなくなると、壊れたページが公開される。
// 加えて、実際のビルド結果が検査を通ること (非公開と公開の両方)。正常な書き方の網羅は目的にしない。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { build, workSections } from "../src/build.mjs";
import { checkPage, checkSite } from "../src/check.mjs";

const ctx = {
  origin: "https://a11v.example",
  indexable: false,
  urlPaths: new Set(["/", "/plugin-a"]),
  ids: new Map([["/", new Set(["main", "f-agent-first"])], ["/plugin-a", new Set()]]),
};

const page = (body = "<p>ok</p>", head = "") => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>t</title><meta name="description" content="d"><meta name="robots" content="noindex">
<meta name="theme-color" content="#fff" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#000" media="(prefers-color-scheme: dark)">
<link rel="canonical" href="https://a11v.example/"><meta property="og:title" content="t">
<meta property="og:image" content="https://a11v.example/og.png"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:image" content="https://a11v.example/og.png">
<link rel="icon" href="data:image/svg+xml,x">${head}</head><body><main id="main">${body}</main></body></html>`;

const problems = (html, name = "index.html", c = ctx) => checkPage(name, html, c);

test("基準となるページは、問題なしと判定される", () => {
  assert.deepEqual(problems(page()), []);
});

// 検出できなければならない状態の表: [名前, ページ, 問題の文言の一部]
const bad = [
  ["本体が 10 KB 以上", page(`<p>${randomBytes(30000).toString("base64")}</p>`), "Brotli"],
  ["実行される script", page("<p>x</p><script>alert(1)</script>"), "実行される script"],
  ["外部の script", page('<script src="/a.js"></script>'), "実行される script"],
  ["Cloudflare の注入", page('<p>x</p><script src="/cdn-cgi/scripts/email-decode.min.js"></script>'), "/cdn-cgi/"],
  ["外部の stylesheet", page("<p>x</p>", '<link rel="stylesheet" href="/s.css">'), "外部のリソース"],
  ["外部の画像", page('<img src="/a.png" alt="">'), "外部のリソース"],
  ["href が #", page('<a href="#">x</a>'), "href が空または #"],
  ["href が空", page('<a href="">x</a>'), "href が空または #"],
  ["存在しないページへのリンク", page('<a href="/missing">x</a>'), "存在しないページ"],
  ["存在しない id へのリンク", page('<a href="/#nope">x</a>'), "存在しない id"],
  ["email_off の外のメールアドレス", page("<p>allegromoltov@a11v.example</p>"), "email_off"],
  ["SVG のパスデータが壊れている", page('<svg><path d="M58.5 0.3Q57.9 0.3 57.50Q57.1-0.4 57.2-1.1"/></svg>'), "SVG"],
  ["og:image がない", page().replace(/<meta property="og:image"[^>]*>/, ""), "og:image がない"],
  ["og:image が別のサイトを指す", page().replace('https://a11v.example/og.png"><meta name="twitter:card"', 'https://other.example/og.png"><meta name="twitter:card"'), "og:image が、このサイトの絶対 URL ではない"],
  ["twitter:card がない", page().replace(/<meta name="twitter:card"[^>]*>/, ""), "twitter:card"],
  ["twitter:image が og:image と異なる", page().replace('<meta name="twitter:image" content="https://a11v.example/og.png">', '<meta name="twitter:image" content="https://a11v.example/x.png">'), "twitter:image が og:image と異なる"],
  ["data URI のファビコンがない", page().replace(/<link rel="icon"[^>]*>/, '<link rel="icon" href="/favicon.ico" sizes="48x48">'), "data URI のファビコンがない"],
  ["トップが別のファイルをファビコンにする", page("<p>ok</p>", '<link rel="icon" href="/other.png">'), "ファビコンが data URI ではない"],
  ["非公開なのに noindex がない", page().replace('<meta name="robots" content="noindex">', ""), "noindex"],
];
for (const [name, html, expected] of bad) {
  test(`検出する: ${name}`, () => {
    const found = problems(html);
    assert.ok(found.some((x) => x.includes(expected)), `想定の問題 (${expected}) が見つからない: ${JSON.stringify(found)}`);
  });
}

test("トップは、data URI に加えて /favicon.ico を示してよい。トップ以外は示せない", () => {
  const withIco = page("<p>ok</p>", '<link rel="icon" href="/favicon.ico" sizes="48x48">');
  assert.deepEqual(problems(withIco), []);
  const other = problems(withIco, "plugin-a.html").filter((x) => !x.includes("canonical"));
  assert.ok(other.some((x) => x.includes("ファビコンが data URI ではない")), JSON.stringify(other));
});

test("email_off で囲んだメールアドレスは、問題にしない", () => {
  assert.deepEqual(problems(page("<p><!--email_off-->allegromoltov@a11v.example<!--/email_off--></p>")), []);
});

const catalog = {
  groups: [{ id: "product" }],
  productCategories: [{ id: "b", title: "Second" }, { id: "a", title: "First" }],
  items: [
    { slug: "last", group: "product", category: "a", position: 3 },
    { slug: "first", group: "product", category: "a", position: 1 },
    { slug: "featured", group: "product", category: "b", position: 1 },
  ],
  listOnly: [{ url: "https://example.org/", group: "product", category: "a", position: 2 }],
};

test("カテゴリの定義順を使い、詳細ページの間にも一覧専用の製品を置ける", () => {
  const sections = workSections(catalog);
  assert.deepEqual(sections.flatMap((s) => s.rows.map((r) => r.href)),
    ["/featured", "/first", "https://example.org/", "/last"]);
});

test("未分類、掲載位置の不備、重複、脱落を拒否する", () => {
  for (const invalid of [{ category: undefined }, { category: "unknown" }, { position: 0 },
    { position: 1.5 }, { position: 1 }, { slug: "first" }, { group: "unknown" }]) {
    const data = structuredClone(catalog);
    Object.assign(data.items[0], invalid);
    assert.throws(() => workSections(data), /Unknown category|Invalid|Missing/, JSON.stringify(invalid));
  }
  assert.throws(() => workSections({ ...catalog, productCategories: [...catalog.productCategories, catalog.productCategories[0]] }), /Invalid product category/);
});

test("実際のビルド結果が検査を通る (非公開と公開)", () => {
  for (const indexable of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), "a11v-site-"));
    try {
      build({ outDir: dir, indexable, contact: "contact@a11v.example" });
      const { items, listOnly } = JSON.parse(readFileSync(new URL("../data/site.json", import.meta.url), "utf8"));
      const home = readFileSync(join(dir, "index.html"), "utf8");
      const products = [...home.matchAll(/<tbody class="category">([\s\S]*?)<\/tbody>/g)]
        .flatMap((m) => [...m[1].matchAll(/<td data-l="Name"><a href="([^"]+)"/g)].map((a) => a[1]));
      const expected = [...items, ...listOnly].filter((x) => x.group === "product").map((x) => x.slug ? "/" + x.slug : x.url);
      assert.deepEqual(products.sort(), expected.sort());
      for (const item of items) {
        const html = readFileSync(join(dir, item.slug + ".html"), "utf8");
        const suffix = item.release === null ? "" : ` (latest release ${item.release.split(" ")[0]})`;
        assert.ok(html.includes(`Updated ${item.updated}${suffix}.`), item.slug);
      }
      const r = checkSite(dir);
      assert.deepEqual(r.problems, [], `indexable=${indexable}`);
      assert.equal(r.indexable, indexable);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("og:image が指すファイルがない、または PNG ではない場合は検出する", () => {
  const dir = mkdtempSync(join(tmpdir(), "a11v-site-"));
  try {
    build({ outDir: dir, indexable: true, contact: "contact@a11v.example" });
    rmSync(join(dir, "og.png"));
    assert.ok(checkSite(dir).problems.some((x) => x.includes("og:image が指すファイルがない")));
    writeFileSync(join(dir, "og.png"), "not a png at all, just text");
    assert.ok(checkSite(dir).problems.some((x) => x.includes("PNG ではない")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("README が参照する画像 (バッジとロゴ) の欠落・実行される要素・パスの破損を検出する", () => {
  const dir = mkdtempSync(join(tmpdir(), "a11v-site-"));
  try {
    build({ outDir: dir, indexable: true, contact: "contact@a11v.example" });
    assert.deepEqual(checkSite(dir).problems, []);
    rmSync(join(dir, "logo-on-dark.svg"));
    assert.ok(checkSite(dir).problems.some((x) => x.includes("logo-on-dark.svg: ファイルがない")));
    build({ outDir: dir, indexable: true, contact: "contact@a11v.example" });
    const badge = join(dir, "badge.svg");
    const src = readFileSync(badge, "utf8");
    writeFileSync(badge, src.replace("</svg>", '<script>alert(1)</script></svg>'));
    assert.ok(checkSite(dir).problems.some((x) => x.includes("badge.svg: 実行される要素か外部の参照を含む")));
    writeFileSync(badge, src.replace(/d="([^"]{20})/, 'd="M58.5 0.3Q57.9 0.3 57.50Q57.1-0.4 57.2-1.1 $1').replace(/^(<svg[^>]*>)/, "$1"));
    assert.ok(checkSite(dir).problems.some((x) => x.includes("badge.svg: SVG のパスデータが壊れている")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("明暗の背景用のロゴの字形が、logo.svg とずれたことを検出する", () => {
  const dir = mkdtempSync(join(tmpdir(), "a11v-site-"));
  try {
    build({ outDir: dir, indexable: true, contact: "contact@a11v.example" });
    assert.deepEqual(checkSite(dir).problems, []);
    const f = join(dir, "logo-on-dark.svg");
    writeFileSync(f, readFileSync(f, "utf8").replace(/d="M3.8 1.4/, 'd="M3.9 1.4'));
    assert.ok(checkSite(dir).problems.some((x) => x.includes("logo-on-dark.svg: 字形が assets/logo.svg と異なる")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("日本時間の年越しを全ページに反映する", (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const dir = mkdtempSync(join(tmpdir(), "a11v-year-"));
  try {
    for (const [utc, years] of [
      ["2026-12-31T14:59:59Z", "2026"],
      ["2026-12-31T15:00:00Z", "2026–2027"],
      ["2027-12-31T15:00:00Z", "2026–2028"],
    ]) {
      t.mock.timers.setTime(Date.parse(utc));
      build({ outDir: dir, indexable: true, contact: "contact@a11v.example" });
      const pages = readdirSync(dir).filter((name) => name.endsWith(".html"));
      assert.ok(pages.includes("index.html"));
      for (const name of pages) {
        const html = readFileSync(join(dir, name), "utf8");
        assert.ok(html.includes("<footer>&copy; " + years + " AllegroMoltoV."), name);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
