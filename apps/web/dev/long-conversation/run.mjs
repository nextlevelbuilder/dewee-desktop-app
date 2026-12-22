// Drives the long-conversation page in Chromium and checks that a log of 10,000 messages keeps
// the reader's place, focus, selection and row state while it mounts only part of its rows.
//
//   pnpm --filter @dewee/web exec vite build -c dev/long-conversation/vite.config.ts
//   node apps/web/dev/long-conversation/run.mjs [--count 10000] [--measure] [--shots <folder>]
//
// `--measure` prints the numbers without failing, to compare a build of an earlier version
// (build it with CHECKOUT=<that checkout> OUT_DIR=<folder>, then pass --dist <folder>).
// Playwright is not a dependency of this repository: it is resolved from the environment.
import { createReadStream, existsSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { chromium } = createRequire(import.meta.url)("playwright");
const { values: args } = parseArgs({
  options: {
    count: { type: "string", default: "10000" },
    dist: { type: "string", default: fileURLToPath(new URL("./dist", import.meta.url)) },
    measure: { type: "boolean", default: false },
    shots: { type: "string" },
  },
});
const PORT = 5329;
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
const server = createServer((req, res) => {
  const path = normalize(new URL(req.url, "http://x").pathname).replace(/\/$/, "/index.html");
  const file = join(args.dist, path);
  if (!file.startsWith(args.dist) || !existsSync(file)) return res.writeHead(404).end();
  res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
});
await new Promise((ok) => server.listen(PORT, "127.0.0.1", ok));

let failed = false;
/** Prints a number or value, and whether it is what the log promises. */
const check = (name, value, ok) => {
  if (!ok) failed = true;
  const shown = typeof value === "number" ? Math.round(value * 10) / 10 : value;
  console.log(`${args.measure ? "    " : ok ? "ok  " : "FAIL"} ${name}: ${shown}`);
};

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
  page.on("pageerror", (e) => check("page error", String(e), false));
  const started = Date.now();
  await page.goto(`http://127.0.0.1:${PORT}/?count=${args.count}`);
  await page.waitForSelector("li.msg", { timeout: 120_000 });
  await page.evaluate(() => {
    const log = document.querySelector("section.cv-list");
    const viewTop = () => log.getBoundingClientRect().top;
    // Resolves once a frame is drawn: resize observers run after the frame's animation callbacks.
    const frame = () => new Promise((ok) => requestAnimationFrame(() => setTimeout(ok)));
    const messages = () => [...document.querySelectorAll("li.msg")].filter((li) => /No\. \d+:/.test(li.textContent));
    const numberIn = (li) => Number(/No\. (\d+):/.exec(li.textContent)[1]);
    window.t = {
      log,
      frame,
      numberIn,
      messages,
      find: (n) => messages().find((li) => numberIn(li) === n),
      /** A message in the middle of the view. */
      inView: () => messages().find((li) => li.getBoundingClientRect().bottom > viewTop() + 200),
      fromEnd: () => log.scrollHeight - log.scrollTop - log.clientHeight,
      async settle(n = 4) {
        for (let i = 0; i < n; i++) await frame();
      },
      async scrollTo(top) {
        log.scrollTop = top;
        await t.settle();
      },
      /** The most a message in view moved on screen, over the frames after `change`. */
      async moved(change) {
        const li = t.inView();
        const n = numberIn(li);
        const before = li.getBoundingClientRect().top;
        let most = 0;
        await change(n);
        for (let i = 0; i < 6; i++) {
          await frame();
          const now = t.find(n);
          most = Math.max(most, now ? Math.abs(now.getBoundingClientRect().top - before) : Number.POSITIVE_INFINITY);
        }
        return most;
      },
    };
  });
  await page.evaluate(() => t.settle(10));
  check("first show, ms", Date.now() - started, true);
  const rows = () => page.evaluate(() => document.querySelectorAll("section.cv-list ol > li").length);
  check("rows mounted at the end", await rows(), (await rows()) < 150);
  check("px from the end at first", await page.evaluate(() => t.fromEnd()), (await page.evaluate(() => t.fromEnd())) < 2);
  if (args.shots) await page.screenshot({ path: join(args.shots, "end.png") });

  // At the end: new messages, an answer growing and a late height are followed.
  const following = async (name, change) => {
    await page.evaluate(change);
    await page.evaluate(() => t.settle());
    const px = await page.evaluate(() => t.fromEnd());
    check(`at the end, ${name}: px from the end`, px, px < 2);
  };
  await following("three messages arrive", () => longConversation.append(3));
  await following("an answer grows", async () => {
    for (let i = 1; i < 30; i++) {
      longConversation.stream("word ".repeat(i * 8));
      await t.frame();
    }
  });
  const chunk = await page.evaluate(async () => {
    const costs = [];
    for (let i = 1; i < 20; i++) {
      const from = performance.now();
      longConversation.stream("chunk ".repeat(i * 5));
      await new Promise((ok) => setTimeout(ok));
      void t.log.scrollHeight;
      costs.push(performance.now() - from);
      await t.frame();
    }
    longConversation.stream(null);
    return costs.sort((a, b) => a - b)[Math.floor(costs.length / 2)];
  });
  check("one streamed chunk, median ms", chunk, true);
  await following("a height arrives late", () => {
    t.messages().at(-2).style.paddingBottom = "300px";
  });

  // Reading history: nothing around it moves what is being read.
  const reading = async (name, change) => {
    const px = await page.evaluate(`t.moved(${change})`);
    check(`reading, ${name}: px moved`, px, px <= 1);
  };
  await page.evaluate(() => t.scrollTo(t.log.scrollHeight * 0.4));
  await reading("50 earlier messages arrive", "() => longConversation.prepend(50)");
  await reading("a message arrives at the end", "() => longConversation.append(1)");
  await reading(
    "an answer grows at the end",
    "async () => { for (let i = 1; i < 10; i++) { longConversation.stream('word '.repeat(i * 9)); await t.frame(); } }",
  );
  await reading("the answer ends", "() => longConversation.stream(null)");
  await reading(
    "a row above gets its height late",
    "() => { const v = t.log.getBoundingClientRect().top; t.messages().filter((li) => li.getBoundingClientRect().bottom < v).at(-1).style.paddingBottom = '240px'; }",
  );
  await reading("every message is read again (reconnect)", "() => longConversation.reload()");
  await reading("a message above is removed", "(n) => longConversation.remove('m' + (n - 3))");
  const first = () =>
    page.evaluate(() => {
      const top = t.log.getBoundingClientRect().top;
      const li = t.messages().find((x) => x.getBoundingClientRect().bottom > top);
      return { n: t.numberIn(li), y: li.getBoundingClientRect().top - top };
    });
  const before = await first();
  await page.setViewportSize({ width: 390, height: 768 });
  await page.evaluate(() => t.settle(8));
  const narrow = await first();
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.evaluate(() => t.settle(8));
  const wide = await first();
  // A message partly above the view is held by its top; rewrapped shorter, it may leave the view.
  const seen = [before, narrow, wide].map(({ n, y }) => `${n} at ${Math.round(y)}`).join(", ");
  check("resize 1024, 390, 1024: first message in view", seen, Math.max(Math.abs(narrow.n - before.n), Math.abs(wide.n - before.n)) <= 1);

  // The wheel, upwards through rows never laid out: each step moves the view by the wheel and no more.
  await page.evaluate(() => t.scrollTo(t.log.scrollHeight * 0.7));
  await page.mouse.move(500, 300);
  let worst = 0;
  for (let i = 0; i < 40; i++) {
    const at = await page.evaluate(() => {
      const li = t.inView();
      return { n: t.numberIn(li), y: li.getBoundingClientRect().top };
    });
    await page.mouse.wheel(0, -240);
    await page.waitForFunction(({ n, y }) => (t.find(n)?.getBoundingClientRect().top ?? 0) !== y, at);
    await page.evaluate(() => t.settle(3));
    const y = await page.evaluate((n) => t.find(n)?.getBoundingClientRect().top ?? Number.POSITIVE_INFINITY, at.n);
    worst = Math.max(worst, Math.abs(y - at.y - 240));
  }
  check("wheel up, 40 steps of 240: worst px off", worst, worst <= 1);

  // Dragging the scrollbar far: the view never stays empty.
  const empty = await page.evaluate(async () => {
    let n = 0;
    for (let i = 0; i < 40; i++) {
      t.log.scrollTop = t.log.scrollHeight * ((i * 0.37) % 1);
      await new Promise((ok) => requestAnimationFrame(() => setTimeout(ok)));
      const r = t.log.getBoundingClientRect();
      const li = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest("li, ol");
      if (!li || li.getAttribute("aria-hidden") === "true") n++;
    }
    return n;
  });
  check("40 far jumps: empty views", empty, empty === 0);

  const timing = await page.evaluate(async () => {
    t.log.scrollTop = t.log.scrollHeight * 0.5;
    await t.settle(10);
    const deltas = [];
    let last = await new Promise((ok) => requestAnimationFrame(ok));
    for (let i = 0; i < 300; i++) {
      t.log.scrollTop -= 120;
      const now = await new Promise((ok) => requestAnimationFrame(ok));
      deltas.push(now - last);
      last = now;
    }
    const sorted = [...deltas].sort((a, b) => a - b);
    return {
      p50: sorted[150],
      p95: sorted[285],
      worst: sorted.at(-1),
      onTime: (deltas.filter((d) => d < 17.5).length / deltas.length) * 100,
    };
  });
  for (const [name, value] of Object.entries(timing)) check(`scrolling, frame ${name}`, value, true);
  check("rows mounted while reading", await rows(), (await rows()) < 150);

  // Focus, a selection and used controls outlive leaving the view.
  await page.evaluate(() => t.scrollTo(t.log.scrollHeight * 0.3));
  const box = page.locator("section.cv-list input[type=checkbox]").first();
  const label = await box.evaluate((el) => el.closest("label").textContent);
  await box.check();
  const focusHeld = await page.evaluate(async () => {
    const el = document.activeElement;
    await t.scrollTo(t.log.scrollHeight * 0.8);
    return el.type === "checkbox" && document.activeElement === el && el.isConnected && t.log.scrollTop > t.log.scrollHeight * 0.7;
  });
  check("focused row kept, view not pulled back", focusHeld, focusHeld);
  await page.focus("input[aria-label=Composer]");
  await page.evaluate(() => t.settle());
  const ticked = await page.evaluate((text) => {
    const el = [...document.querySelectorAll("section.cv-list label")].find((l) => l.textContent === text)?.querySelector("input");
    return el?.checked ?? null;
  }, label);
  check("ticked box still ticked", ticked, ticked === true);
  await page.evaluate(() => longConversation.append(1));
  const typing = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
  check("a new message leaves focus in the composer", typing, typing === "Composer");
  const copied = await page.evaluate(async () => {
    await t.scrollTo(t.log.scrollHeight * 0.5);
    const from = t.inView();
    const n = t.numberIn(from);
    const text = from.querySelector("p").firstChild;
    getSelection().setBaseAndExtent(text, 0, text, 5);
    await t.settle();
    await t.scrollTo(t.log.scrollTop + 9000);
    const to = t.inView();
    const last = t.numberIn(to);
    getSelection().extend(to.querySelector("p").firstChild, 3);
    await t.settle();
    const found = [
      ...getSelection()
        .toString()
        .matchAll(/No\. (\d+):/g),
    ].map((m) => Number(m[1]));
    getSelection().removeAllRanges();
    await t.settle();
    return { expected: last - n, found: found.length };
  });
  check(
    "selection over a long stretch, messages copied",
    `${copied.found} of ${copied.expected}`,
    copied.found === copied.expected && copied.found > 20,
  );

  // The same into the running answer, then up and away from it, and then the answer ends.
  const intoAnswer = await page.evaluate(async () => {
    longConversation.stream("The running answer");
    await t.settle();
    await t.scrollTo(t.log.scrollHeight);
    const from = t.inView();
    const answer = document.querySelector("section.cv-list li[aria-busy=true] p").firstChild;
    getSelection().setBaseAndExtent(from.querySelector("p").firstChild, 0, answer, 11);
    await t.settle();
    const text = getSelection().toString();
    await t.scrollTo(t.log.scrollHeight * 0.3);
    const away = from.isConnected && getSelection().toString() === text;
    longConversation.stream(null);
    longConversation.append(1);
    await t.settle();
    const ended =
      from.isConnected &&
      getSelection()
        .toString()
        .startsWith(text.slice(0, text.lastIndexOf("No. ") + 20));
    getSelection().removeAllRanges();
    await t.settle();
    return { chars: text.length, away, ended };
  });
  check(
    "selection into the running answer: characters, same after leaving, messages kept when it ends",
    `${intoAnswer.chars}, ${intoAnswer.away}, ${intoAnswer.ended}`,
    intoAnswer.chars > 50 && intoAnswer.away && intoAnswer.ended,
  );

  const nearEnd = await page.evaluate(async () => {
    await t.scrollTo(t.log.scrollHeight);
    await t.scrollTo(t.log.scrollTop - 60);
    longConversation.reload();
    await t.settle();
    return t.fromEnd();
  });
  check("60px above the end, the same messages again: px from the end", nearEnd, Math.abs(nearEnd - 60) <= 1);
  await page.evaluate(() => t.scrollTo(t.log.scrollHeight * 0.5));

  const semantics = await page.evaluate(() => {
    const li = t.inView();
    return `${li.getAttribute("aria-posinset")} of ${li.getAttribute("aria-setsize")}`;
  });
  check("place of a row in view", semantics, /^\d+ of \d+$/.test(semantics));
  if (args.shots) {
    await page.screenshot({ path: join(args.shots, "reading.png") });
  }

  // Find in the conversation: a match far away is mounted, in view and marked; the list stays windowed.
  const findBox = page.getByRole("textbox", { name: "Find in this conversation" });
  const target = await page.evaluate(() => t.numberIn(t.inView()) - 3000);
  const found = () =>
    page.evaluate(() => {
      const marked = [...(CSS.highlights.get("cv-find-current") ?? [])][0];
      const spot = marked?.getBoundingClientRect();
      const view = t.log.getBoundingClientRect();
      return {
        text: marked?.toString() ?? "",
        inView: !!spot && spot.height > 0 && spot.top >= view.top && spot.bottom <= view.bottom,
        y: spot?.top,
        count: document.querySelector(".cv-find-count").textContent,
        mounted: document.querySelectorAll("section.cv-list ol > li").length,
      };
    });
  if (target > 100_000) {
    // Typed letter by letter, the first letters are found far away and the whole is found nowhere.
    const place = await first();
    await page.getByRole("button", { name: "Find in this conversation" }).click();
    const letters = `No. ${target}zz`;
    let away = 0;
    for (const letter of letters) {
      await page.keyboard.type(letter);
      away = Math.max(away, place.n - (await first()).n);
    }
    check("find that ends with no match: most messages away while typing", away, away > 100);
    await page.keyboard.press("Escape");
    await page.evaluate(() => t.settle(8));
    const back = await first();
    const off = Math.abs(back.y - place.y);
    check("find that ends with no match, closed: message and px off", `${back.n - place.n}, ${off}`, back.n === place.n && off <= 1);
    await page.getByRole("button", { name: "Find in this conversation" }).click();
    await findBox.fill(`No. ${target}:`);
    const far = await found();
    check("find a message 3,000 back", `${far.text} ${far.count}`, far.text === `No. ${target}:` && far.count === "1 of 1" && far.inView);
    check("find: rows mounted", far.mounted, far.mounted < 150);
    await page.evaluate(() => t.settle(8));
    const later = await found();
    check("find: px the match moved after it was reached", Math.abs(later.y - far.y), Math.abs(later.y - far.y) <= 1);
    const asked = Date.now();
    await findBox.fill("gia");
    check("find: ms for a common word", Date.now() - asked, true);
    let lost = 0;
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press(i < 40 ? "Enter" : "Shift+Enter");
      if (!(await found()).inView) lost++;
    }
    check("find: 60 steps, matches not in view", lost, lost === 0);
    if (args.shots) await page.screenshot({ path: join(args.shots, "find.png") });
    const held = await page.evaluate(() => t.numberIn(t.inView()));
    await page.keyboard.press("Escape");
    await page.evaluate(() => t.settle(8));
    const closed = await page.evaluate((n) => {
      const r = t.find(n)?.getBoundingClientRect();
      return { shown: !!r && r.bottom > t.log.getBoundingClientRect().top, focus: document.activeElement === t.log };
    }, held);
    check("find closed: same message in view, focus in the log", `${closed.shown}, ${closed.focus}`, closed.shown && closed.focus);
  }

  // Find in page needs every row; the log mounts them once someone searches, and keeps its place.
  const place = await page.evaluate(() => ({ n: t.numberIn(t.inView()), y: t.inView().getBoundingClientRect().top }));
  const asked = Date.now();
  await page.keyboard.press("Control+f");
  await page.waitForFunction((n) => t.messages().length >= n, Number(args.count), { timeout: 120_000 }).catch(() => {});
  check(
    "find in page: messages mounted",
    await page.evaluate(() => t.messages().length),
    (await page.evaluate(() => t.messages().length)) >= Number(args.count),
  );
  check("find in page: ms until mounted", Date.now() - asked, true);
  await page.evaluate(() => t.settle());
  const y = await page.evaluate((n) => t.find(n).getBoundingClientRect().top, place.n);
  check("find in page: px moved", Math.abs(y - place.y), Math.abs(y - place.y) <= 1);
} finally {
  await browser.close();
  server.close();
}

if (failed && !args.measure) process.exitCode = 1;
