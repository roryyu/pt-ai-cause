/**
 * HTML → PDF 打印（无头浏览器）
 *
 * 优先使用本机 Chrome（channel=chrome，本地开发），不可用时回退 Playwright 自带 Chromium
 * （服务器镜像中由 Dockerfile 安装，并装有中文字体）。多份 HTML 复用同一个浏览器实例。
 */

/** 依次把 HTML 打印成 A4 PDF，返回与输入等长的字节数组 */
export async function renderPdfs(htmls: string[]): Promise<Uint8Array[]> {
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
  try {
    const out: Uint8Array[] = [];
    for (const html of htmls) {
      const page = await browser.newPage();
      try {
        await page.setContent(html, { waitUntil: "load" });
        out.push(await page.pdf({ format: "A4", printBackground: true, preferCSSPageSize: true }));
      } finally {
        await page.close();
      }
    }
    return out;
  } finally {
    await browser.close();
  }
}
