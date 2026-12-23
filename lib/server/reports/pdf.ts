/**
 * HTML → PDF / PNG（无头浏览器）
 *
 * 优先使用本机 Chrome（channel=chrome，本地开发），不可用时回退 Playwright 自带 Chromium
 * （服务器镜像中由 Dockerfile 安装，并装有中文字体）。多份 HTML 复用同一个浏览器实例。
 */
import type { Page } from "playwright";

/** 依次打开每份 HTML 并取产物，返回与输入等长的字节数组 */
async function renderEach(htmls: string[], deviceScaleFactor: number, capture: (page: Page) => Promise<Uint8Array>): Promise<Uint8Array[]> {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
  try {
    const out: Uint8Array[] = [];
    for (const html of htmls) {
      const page = await browser.newPage({ deviceScaleFactor });
      try {
        await page.setContent(html, { waitUntil: "load" });
        out.push(await capture(page));
      } finally {
        await page.close();
      }
    }
    return out;
  } finally {
    await browser.close();
  }
}

/** 依次把 HTML 打印成 A4 PDF */
export async function renderPdfs(htmls: string[]): Promise<Uint8Array[]> {
  return renderEach(htmls, 1, (page) => page.pdf({ format: "A4", printBackground: true, preferCSSPageSize: true }));
}

/** 把 HTML 中的指定元素截成 PNG（2 倍清晰度，手机上放大仍清楚） */
export async function renderPng(html: string, selector: string): Promise<Uint8Array> {
  const [png] = await renderEach([html], 2, (page) => page.locator(selector).screenshot({ type: "png" }));
  return png!;
}
