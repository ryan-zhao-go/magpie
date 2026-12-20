// Run with Node's test runner and Playwright on the module path; see README.md.
// A routing group may give an unanswered non-final member a deadline. The
// setting round-trips in seconds, reasoning does not count, and its card says
// when it will move on. Covered in six languages, both engines and widths.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { test } = require("node:test");
const { chromium, webkit } = require("playwright");
const { strings } = require("./strings.cjs");

const assets = path.resolve(__dirname, "../assets");
const models = [
  { id: "oa/gpt-6.1-sol", name: "gpt-6.1-sol", providerName: "OpenAI", icon: "generic" },
  { id: "an/claude-opus-5-5", name: "claude-opus-5-5", providerName: "Anthropic", icon: "generic" },
];
const members = models.map((m) => m.id);
const saved = { firstToken: 0, answerTimeout: 0, review: "", routing: "order", pick: "", classifyImage: false };
const groups = () => ({ models, pools: [], groups: [{ id: "sol", name: "Sol", members, routing: saved.routing, pick: saved.pick, review: saved.review, classifyImage: saved.classifyImage, ready: true,
  firstToken: saved.firstToken, answerTimeout: saved.answerTimeout, memberInfo: members.map((id) => ({ id, ready: true })) }] });

const languages = ["en", "zh", "zh-TW", "ja", "de", "ko"];

function serve(lang, posts) {
  const state = { agents: [{ id: "codex", name: "Codex", path: "/test/codex", fields: [] }], profiles: [], settings: { lang, theme: "light" } };
  return async (r) => {
    const url = new URL(r.request().url());
    const json = (data) => r.fulfill({ json: data });
    if (url.pathname === "/boot.js") return r.fulfill({ contentType: "text/javascript", body: `window.bootPrefs = {lang:"${lang}",theme:"light",web:true};` });
    if (url.pathname === "/wails/runtime.js") return r.fulfill({ contentType: "text/javascript", body: "export const Window = {};" });
    if (url.pathname === "/api/state") return json(state);
    if (url.pathname === "/api/plugins") return json({ plugins: [] });
    if (url.pathname === "/api/gateway/trace") return url.searchParams.get("wait") ? new Promise(() => {}) : json({ mine: true, now: new Date().toISOString(), seq: 1, totals: {}, routes: [] });
    if (url.pathname === "/api/gateway/history") return json({ cut: false, days: [], routes: [] });
    if (url.pathname === "/api/groups") return json(groups());
    if (url.pathname.startsWith("/api/groups/")) {
      const body = JSON.parse(r.request().postData() || "{}");
      posts.push({ path: url.pathname, body });
      saved.firstToken = body.firstToken || 0;
      saved.answerTimeout = body.answerTimeout || 0;
      saved.review = body.review || "";
      saved.routing = body.routing ?? saved.routing;
      saved.pick = body.pick ?? saved.pick;
      saved.classifyImage = !!body.classifyImage;
      return json(groups());
    }
    if (url.pathname === "/api/providers") return json({ providers: [], presets: [], excluded: [], gateway: { running: true, window: true, url: "http://127.0.0.1:3999" } });
    if (url.pathname.startsWith("/api/")) return json({});
    const file = path.join(assets, url.pathname === "/" ? "index.html" : url.pathname);
    await r.fulfill({ body: await fs.readFile(file), contentType: { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png" }[path.extname(file)] });
  };
}

async function reachControl(page, loc, width) {
  await loc.waitFor();
  const inFoot = await loc.evaluate((el) => !!el.closest(".view-foot"));
  await page.mouse.move(width / 2, 600);
  let settled = 0;
  for (let i = 0; i < 30; i++) {
    const position = await loc.evaluate((el, inFoot) => {
      const box = el.getBoundingClientRect();
      const headingBottom = Math.max(0, ...[...document.querySelectorAll(".rt-gedit .ehead.stuck")]
        .map((heading) => heading.getBoundingClientRect())
        .filter((heading) => heading.bottom > 0 && heading.top < innerHeight && heading.right > box.left && heading.left < box.right)
        .map((heading) => heading.bottom));
      const footTop = inFoot ? 2000 : document.querySelector(".view-foot")?.getBoundingClientRect().top ?? 2000;
      const bottom = Math.min(footTop, innerHeight, 2000);
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return {
        above: box.top < headingBottom,
        below: box.bottom > bottom,
        clear: hit === el || el.contains(hit),
      };
    }, inFoot);
    if (!position.above && !position.below && position.clear) {
      if (++settled === 2) return loc;
      await page.waitForTimeout(50);
      continue;
    }
    settled = 0;
    await page.mouse.wheel(0, position.above ? -400 : position.below ? 400 : -80);
    await page.waitForTimeout(50);
  }
  return loc;
}

test("a reached narrow control is not under a sticky editor heading", async (t) => {
  const browser = await chromium.launch({ channel: "chromium" });
  t.after(() => browser.close());
  const page = await (await browser.newContext({ viewport: { width: 420, height: 800 }, reducedMotion: "reduce" })).newPage();
  page.setDefaultTimeout(1000);
  await page.setContent(`
    <style>
      body { height: 2000px; margin: 0 }
      .rt-gedit .ehead { position: fixed; inset: 0 0 auto; height: 100px; z-index: 2; background: white }
      #target { position: absolute; top: 220px; left: 120px }
      .view-foot { position: fixed; top: 700px }
    </style>
    <div class="rt-gedit"><div class="ehead folds stuck"></div><button id="target">Target</button></div>
    <div class="view-foot"></div>
    <script>target.addEventListener("click", () => target.dataset.clicked = "yes")</script>
  `);
  await page.evaluate(() => scrollTo(0, 190));
  const target = page.locator("#target");
  await reachControl(page, target, 420);
  assert.equal(await target.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    return hit === el || el.contains(hit);
  }), true, "the target's centre is clear of the sticky heading");
  await target.click();
  assert.equal(await target.getAttribute("data-clicked"), "yes");
});

for (const engine of (process.env.BROWSER ? [process.env.BROWSER] : ["chromium", "webkit"])) {
  for (const lang of languages) for (const width of [1100, 420]) {
    test(`${engine} ${lang} ${width}: a group moves on when no answer comes`, async (t) => {
      saved.firstToken = saved.answerTimeout = 0;
      saved.review = members[1];
      saved.routing = "order";
      saved.classifyImage = true;
      const browser = await (engine === "webkit" ? webkit.launch() : chromium.launch({ channel: "chromium" }));
      const page = await (await browser.newContext({ viewport: { width, height: 2000 }, reducedMotion: "reduce" })).newPage();
      t.after(() => browser.close());
      page.setDefaultTimeout(6000);
      page.setDefaultNavigationTimeout(60000);
      const errors = [], posts = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.route("**/*", serve(lang, posts));
      await page.goto("http://magpie.test/?view=groups");
      const card = page.locator(".rt-group", { hasText: "Sol" });
      await card.waitFor();
      const tr = (key, vars) => page.evaluate(([key, vars]) => t(key, vars), [key, vars]);
      const tagText = await tr("Next after {n} without an answer", { n: "__DURATION__" });
      const w = {
        edit: await tr("Edit"), save: await tr("Save"), label: await tr("No answer"), wait: await tr("Wait"), min: await tr("1 min"),
        tag: new RegExp(tagText.split("__DURATION__").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+")),
        waits: await tr("Every member is waited for, however long it reasons before answering."),
      };
      const reach = (loc) => reachControl(page, loc, width);
      const open = async () => (await reach(card.locator("button", { hasText: w.edit }))).click();
      const save = async () => {
        await (await reach(page.locator(".rt-gedit button.primary", { hasText: w.save }))).click();
        await page.waitForFunction(() => !document.querySelector(".rt-gedit"));
        return posts.filter((p) => p.path === "/api/groups/save").at(-1).body;
      };
      await open();
      const row = page.locator(".rt-gedit .rt-gadv label", { hasText: w.label }).locator("xpath=following-sibling::div[1]");
      await reach(row);
      assert.equal(await row.locator(".opt.on").textContent(), w.wait);
      assert((await row.locator(".hint").textContent()).startsWith(w.waits));
      const minOpt = await reach(row.locator(".opt", { hasText: w.min }));
      const minBox = await minOpt.boundingBox();
      const footTop = await page.evaluate(() => document.querySelector(".view-foot")?.getBoundingClientRect().top ?? 2000);
      assert(minBox && minBox.y + minBox.height <= footTop, `option ${w.min} sits behind .view-foot (${minBox?.y + minBox?.height} > ${footTop})`);
      await minOpt.click();
      const firstSave = await save();
      assert.equal(firstSave.answerTimeout, 60);
      assert.equal(firstSave.review, members[1]);
      assert.equal(firstSave.classifyImage, true);
      await card.locator(".tag", { hasText: w.tag }).waitFor();

      await open();
      await reach(row);
      assert.equal(await row.locator(".opt.on").textContent(), w.min);
      await (await reach(row.locator(".opt", { hasText: await tr("Custom") }))).click();
      const minutes = await reach(row.locator("input.answer-in"));
      await minutes.fill("2.5");
      assert.equal(await minutes.getAttribute("aria-invalid"), "false");
      const customSave = await save();
      assert.equal(customSave.answerTimeout, 150);
      assert.equal(customSave.review, members[1]);
      assert.equal(customSave.classifyImage, true);

      await open();
      await reach(row);
      assert.equal(await minutes.inputValue(), "2.5");
      await (await reach(row.locator(".opt", { hasText: w.wait }))).click();
      assert.equal((await save()).answerTimeout, 0);
      assert.deepEqual(errors, []);
    });
  }
  test(`${engine}: answerTimeout alone opens Advanced in the group editor`, async (t) => {
    saved.firstToken = 0;
    saved.answerTimeout = 60;
    saved.review = "";
    saved.routing = "";
    saved.classifyImage = false;
    const browser = await (engine === "webkit" ? webkit.launch() : chromium.launch({ channel: "chromium" }));
    const page = await (await browser.newContext({ viewport: { width: 1100, height: 2000 }, reducedMotion: "reduce" })).newPage();
    t.after(() => browser.close());
    page.setDefaultTimeout(6000);
    page.setDefaultNavigationTimeout(60000);
    const errors = [], posts = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", serve("en", posts));
    await page.goto("http://magpie.test/?view=groups");
    const card = page.locator(".rt-group", { hasText: "Sol" });
    await card.waitFor();
    await card.locator("button", { hasText: "Edit" }).click();
    const adv = page.locator(".rt-gedit .rt-gadv");
    await adv.waitFor();
    assert.equal(await adv.evaluate((d) => d.open), true, "Advanced opens when only answerTimeout is set");
    await adv.locator("label", { hasText: "No answer" }).waitFor();
    assert.deepEqual(errors, []);
  });
  test(`${engine}: card routing and manual pick preserve answerTimeout`, async (t) => {
    saved.firstToken = 0;
    saved.answerTimeout = 60;
    saved.review = "";
    saved.routing = "order";
    saved.pick = "";
    saved.classifyImage = false;
    const browser = await (engine === "webkit" ? webkit.launch() : chromium.launch({ channel: "chromium" }));
    const page = await (await browser.newContext({ viewport: { width: 1100, height: 2000 }, reducedMotion: "reduce" })).newPage();
    t.after(() => browser.close());
    page.setDefaultTimeout(6000);
    page.setDefaultNavigationTimeout(60000);
    const errors = [], posts = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.route("**/*", serve("en", posts));
    await page.goto("http://magpie.test/?view=groups");
    const card = page.locator(".rt-group", { hasText: "Sol" });
    await card.waitFor();
    await card.locator(".rt-groute").click();
    const menu = page.locator(".proto-menu");
    await menu.waitFor();
    await menu.locator(".pm-item", { hasText: "Manual" }).click();
    await page.waitForFunction(() => !!document.querySelector(".rt-group .rt-picks"));
    const routeSave = posts.filter((p) => p.path === "/api/groups/save").at(-1).body;
    assert.equal(routeSave.routing, "manual");
    assert.equal(routeSave.answerTimeout, 60, "card routing save keeps answerTimeout");
    await card.locator(`.rt-pick[data-member="${members[1]}"]`).click();
    await page.waitForFunction((m) => document.querySelector(`.rt-pick[data-member="${m}"]`)?.getAttribute("aria-checked") === "true", members[1]);
    const pickSave = posts.filter((p) => p.path === "/api/groups/save").at(-1).body;
    assert.equal(pickSave.pick, members[1]);
    assert.equal(pickSave.answerTimeout, 60, "manual pick save keeps answerTimeout");
    await card.locator(".rt-groute").click();
    await menu.waitFor();
    await menu.locator(".pm-item", { hasText: "In order" }).click();
    await card.locator(".tag", { hasText: "Next after 60 s without an answer" }).waitFor();
    const backSave = posts.filter((p) => p.path === "/api/groups/save").at(-1).body;
    assert.equal(backSave.routing, "order");
    assert.equal(backSave.answerTimeout, 60, "switching back keeps answerTimeout");
    assert.deepEqual(errors, []);
  });
}

test("every group save preserves answerTimeout and every locale has its copy", async () => {
  const client = await fs.readFile(path.join(assets, "plugins/routing/client.js"), "utf8");
  for (const helper of [/const savedOf = \(g\) => \(\{[^\n]+/, /const editDraftOf = \(g\) => \(\{[^\n]+/]) {
    const match = client.match(helper);
    assert(match, `missing helper ${helper}`);
    assert(match[0].includes("answerTimeout:"), match[0]);
    assert(match[0].includes("review:"), match[0]);
    assert(match[0].includes("classifyImage:"), match[0]);
  }
  for (const literal of client.match(/groupAction\("save", \{[^\n]+/g) || []) {
    if (literal.includes("firstToken:")) {
      assert(literal.includes("answerTimeout:"), literal);
      assert(literal.includes("review:"), literal);
      assert(literal.includes("classifyImage:"), literal);
    }
  }
  assert(client.includes('["answerTimeout", "No answer"]'), "HIST_FIELDS includes answerTimeout");
  const { I18N } = strings();
  for (const key of [
    "No answer", "Next after {n} without an answer",
    "Every member is waited for, however long it reasons before answering.",
    "A member that still has no answer text or tool call after {n} is let go and the next one asked. Reasoning does not count as an answer, and none of that member's output reaches the agent. It does not rest for this. The last member is always waited for.",
  ]) for (const lang of ["zh", "zh-TW", "ja", "de", "ko"]) assert(I18N[lang][key], `${lang}: ${key}`);
});
