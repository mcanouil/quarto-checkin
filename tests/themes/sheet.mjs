// Puts the pictures of the theme check together, in one picture.
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

const output = fileURLToPath(new URL("output/", import.meta.url));

export default async function sheet() {
  if (!existsSync(output)) return;
  const names = readdirSync(output).filter((file) => file.endsWith(".png") && file !== "all.png");
  if (names.length === 0) return;
  const figures = names.map((file) => `<figure><img src="${file}"><figcaption>${file.slice(0, -4)}</figcaption></figure>`);
  const style = "body{display:grid;grid-template-columns:repeat(5,1fr);gap:8px;margin:8px;font:14px sans-serif}figure{margin:0}img{width:100%;border:1px solid #888}";
  writeFileSync(`${output}all.html`, `<!doctype html><style>${style}</style>${figures.join("")}`);
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  await page.goto(pathToFileURL(`${output}all.html`).href);
  await page.screenshot({ path: `${output}all.png`, fullPage: true });
  await browser.close();
}
