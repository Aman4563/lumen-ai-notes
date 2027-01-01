// Makes public/share-picture.jpg, which a message shows for a link to Lumen:
// the top of Home in the light theme, 1200 x 630. `npm run share:picture`
// builds the app and runs this. The number of chapters in the picture is also
// written into the file, as a JPEG comment: audit_app.mjs reads it there and
// asks for a new picture once the course has another number of chapters.
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import puppeteer from "puppeteer-core";
import { startApplicationServer, silentLogger } from "../server/server.mjs";

const target = resolve(import.meta.dirname, "../public/share-picture.jpg");
const executablePath = process.env.CHROME_PATH || [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser",
].find(existsSync);
if (!executablePath) throw new Error("Install Chrome or set CHROME_PATH before making the picture.");

const withComment = (jpeg, text) => {
  // The comment follows the first segment, which JPEG readers expect in front.
  const at = 4 + jpeg.readUInt16BE(4);
  const head = Buffer.from([0xff, 0xfe, 0, 0]);
  head.writeUInt16BE(2 + text.length, 2);
  return Buffer.concat([jpeg.subarray(0, at), head, Buffer.from(text, "latin1"), jpeg.subarray(at)]);
};

const app = await startApplicationServer({ env: { HOST: "127.0.0.1", PORT: "0", AI_ENABLED: "false", WEB_SEARCH_ENABLED: "false" }, logger: silentLogger });
const userDataDir = await mkdtemp(join(tmpdir(), "lumen-share-picture-"));
let browser;
try {
  browser = await puppeteer.launch({ executablePath, headless: true, userDataDir, args: ["--no-first-run"] });
  const page = await browser.newPage();
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
  // 960 x 504 at 1.25: the whole banner with its button, still readable small.
  await page.setViewport({ width: 960, height: 1000, deviceScaleFactor: 1.25 });
  await page.goto(`http://127.0.0.1:${app.server.address().port}/#/home`, { waitUntil: "networkidle2" });
  const [shown] = await page.$eval(".welcome-block p", (line) => line.textContent.match(/\d+ chapters/) || []);
  if (!shown) throw new Error("Home does not say how many chapters there are, so the picture can't either.");
  await page.evaluate(() => document.fonts.ready);
  await new Promise((done) => setTimeout(done, 800));
  const picture = await page.screenshot({ type: "jpeg", quality: 92, clip: { x: 0, y: 0, width: 960, height: 504 } });
  await writeFile(target, withComment(Buffer.from(picture), shown));
  console.log(`${target}: ${shown}, ${picture.length} bytes. The next build takes it along.`);
} finally {
  await browser?.close();
  await rm(userDataDir, { recursive: true, force: true });
  await new Promise((done) => { app.server.closeAllConnections(); app.server.close(done); });
}
