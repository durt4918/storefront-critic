import fs from "node:fs/promises";
import path from "node:path";
import { chromium, type Page } from "playwright";
import { PNG } from "pngjs";

export type ViewportName = "desktop" | "mobile";

export interface ConsoleErrorInfo {
  viewport: ViewportName;
  type: "console.error" | "pageerror";
  text: string;
  location?: string;
}

export interface FailedRequestInfo {
  viewport: ViewportName;
  url: string;
  method: string;
  status: number;
  statusText: string;
  resourceType: string;
}

export interface BrokenImageInfo {
  viewport: ViewportName | "both";
  src: string;
  alt: string;
  selectorHint: string;
}

export interface OverflowCheck {
  hasHorizontalOverflow: boolean;
  scrollWidth: number;
  innerWidth: number;
  overflowPx: number;
}

export interface ViewportDomProbe {
  title: string;
  textLength: number;
  totalImages: number;
  brokenImages: BrokenImageInfo[];
  overflow: OverflowCheck;
}

export interface BlankRenderCheck {
  isBlankRender: boolean;
  desktopTextLength: number;
  mobileTextLength: number;
  isDesktopTextSparse: boolean;
  isMobileTextSparse: boolean;
  isDesktopViewportUniform: boolean;
  isMobileViewportUniform: boolean;
  reasons: string[];
}

export interface CapturedScreenshots {
  desktopAboveFold: { path: string | null; buffer: Buffer };
  desktopFull: { path: string | null; buffer: Buffer };
  mobileAboveFold: { path: string | null; buffer: Buffer };
}

export interface DomHealthMetrics {
  url: string;
  finalUrl: string;
  httpStatus: number | null;
  pageTitle: string;
  capturedAt: string;
  consoleErrors: ConsoleErrorInfo[];
  failedRequests: FailedRequestInfo[];
  desktopOverflow: OverflowCheck;
  mobileOverflow: OverflowCheck;
  totalImages: number;
  brokenImages: BrokenImageInfo[];
  blankRender: BlankRenderCheck;
}

export interface CaptureResult {
  metrics: DomHealthMetrics;
  screenshots: CapturedScreenshots;
}

export interface CaptureOptions {
  /** Directory to save the 3 standardized PNG screenshots. If omitted, screenshots stay in memory only. */
  outDir?: string;
  /** Navigation timeout in milliseconds (default: 30000). */
  timeoutMs?: number;
  /** Additional settle delay after load in milliseconds (default: 600). */
  settleMs?: number;
}

const DESKTOP_VIEWPORT = { width: 1440, height: 900 } as const;
const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;
const MIN_TEXT_LENGTH = 50;

/**
 * Detects whether a PNG buffer is visually uniform (e.g., all-white, all-black,
 * or single-color crash/blank screen) by sampling pixels across the viewport.
 */
export function isUniformBlankImage(pngBuffer: Buffer): boolean {
  const png = PNG.sync.read(pngBuffer);
  const { width, height, data } = png;
  if (width === 0 || height === 0) return true;

  // Sample on a deterministic grid for fast, zero-native-dependency analysis.
  const strideX = Math.max(1, Math.floor(width / 120));
  const strideY = Math.max(1, Math.floor(height / 120));

  const refR = data[0] ?? 0;
  const refG = data[1] ?? 0;
  const refB = data[2] ?? 0;

  let sampled = 0;
  let matching = 0;
  const channelTolerance = 6;

  for (let y = 0; y < height; y += strideY) {
    for (let x = 0; x < width; x += strideX) {
      const idx = (y * width + x) * 4;
      const r = data[idx] ?? 0;
      const g = data[idx + 1] ?? 0;
      const b = data[idx + 2] ?? 0;

      sampled++;
      if (
        Math.abs(r - refR) <= channelTolerance &&
        Math.abs(g - refG) <= channelTolerance &&
        Math.abs(b - refB) <= channelTolerance
      ) {
        matching++;
      }
    }
  }

  if (sampled === 0) return true;
  return matching / sampled >= 0.995;
}

async function settlePage(page: Page, settleMs: number): Promise<void> {
  await page.waitForLoadState("networkidle", { timeout: 8000 }).catch(() => {
    // Pages with persistent telemetry/WebSockets may never reach networkidle.
  });

  await page
    .evaluate(async () => {
      if (document.fonts && document.fonts.ready) {
        await Promise.race([
          document.fonts.ready,
          new Promise((resolve) => setTimeout(resolve, 3000)),
        ]);
      }
    })
    .catch(() => {});

  if (settleMs > 0) {
    await page.waitForTimeout(settleMs);
  }
}

/**
 * Smoothly scrolls down the full page in viewport-sized steps so lazy-loaded images
 * (`loading="lazy"` / IntersectionObserver) trigger and finish loading, waits briefly
 * for network requests to settle, and then returns to y = 0.
 */
async function scrollToLoadLazyImages(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const maxSteps = 40;
    const stepDelayMs = 180;
    const stepSize = Math.max(250, Math.floor(window.innerHeight * 0.75));

    let currentY = 0;
    for (let step = 0; step < maxSteps; step++) {
      const maxScrollY = Math.max(
        0,
        (document.documentElement?.scrollHeight ?? 0) - window.innerHeight,
      );
      if (currentY >= maxScrollY) break;

      currentY = Math.min(currentY + stepSize, maxScrollY);
      window.scrollTo({ top: currentY, left: 0, behavior: "smooth" });
      await new Promise((resolve) => setTimeout(resolve, stepDelayMs));
    }
  });

  // Give newly triggered lazy image requests a brief window to settle
  await page.waitForLoadState("networkidle", { timeout: 4000 }).catch(() => {});
  await page.waitForTimeout(300);

  // Return cleanly to the top so above-the-fold screenshots stay at y = 0
  await page.evaluate(() => {
    window.scrollTo({ top: 0, left: 0, behavior: "instant" as ScrollBehavior });
  });
  await page.waitForTimeout(200);
}

async function runDomProbe(
  page: Page,
  viewport: ViewportName,
  expectedViewportWidth: number,
): Promise<ViewportDomProbe> {
  const probe = await page.evaluate(
    ({ vp, expectedWidth }: { vp: ViewportName; expectedWidth: number }) => {
      const bodyText = document.body?.innerText?.trim() ?? "";
      const scrollWidth = Math.max(
        document.documentElement?.scrollWidth ?? 0,
        document.body?.scrollWidth ?? 0,
      );
      const innerWidth = window.innerWidth;
      // On mobile emulation, Chromium may expand the layout viewport (window.innerWidth)
      // to accommodate overflowing fixed-width elements. Comparing against both innerWidth
      // and the target device width catches both direct overflow and mobile zoom-out overflow.
      const effectiveViewportWidth = Math.min(innerWidth, expectedWidth);
      const overflowPx = Math.max(0, scrollWidth - effectiveViewportWidth);

      const images = Array.from(document.querySelectorAll("img"));
      const brokenImages: Array<{
        viewport: ViewportName;
        src: string;
        alt: string;
        selectorHint: string;
      }> = [];

      for (const img of images) {
        const style = window.getComputedStyle(img);
        const rect = img.getBoundingClientRect();
        const isHidden =
          style.display === "none" ||
          style.visibility === "hidden" ||
          parseFloat(style.opacity || "1") === 0 ||
          rect.width === 0 ||
          rect.height === 0;
        if (isHidden) continue;

        if (img.complete === true && img.naturalWidth === 0) {
          const idPart = img.id ? `#${img.id}` : "";
          const classPart =
            typeof img.className === "string" && img.className.trim()
              ? "." + img.className.trim().split(/\s+/).slice(0, 2).join(".")
              : "";
          brokenImages.push({
            viewport: vp,
            src: img.currentSrc || img.getAttribute("src") || "(missing src)",
            alt: img.alt || "",
            selectorHint: `img${idPart}${classPart}`,
          });
        }
      }

      return {
        title: document.title || "",
        textLength: bodyText.length,
        totalImages: images.length,
        brokenImages,
        overflow: {
          hasHorizontalOverflow: scrollWidth > effectiveViewportWidth,
          scrollWidth,
          innerWidth: effectiveViewportWidth,
          overflowPx,
        },
      };
    },
    { vp: viewport, expectedWidth: expectedViewportWidth },
  );

  return probe;
}

function attachErrorListeners(
  page: Page,
  viewport: ViewportName,
  consoleErrors: ConsoleErrorInfo[],
  failedRequests: FailedRequestInfo[],
): void {
  page.on("console", (msg) => {
    if (msg.type() === "error") {
      const loc = msg.location();
      consoleErrors.push({
        viewport,
        type: "console.error",
        text: msg.text(),
        location: loc?.url ? `${loc.url}:${loc.lineNumber}` : undefined,
      });
    }
  });

  page.on("pageerror", (err) => {
    consoleErrors.push({
      viewport,
      type: "pageerror",
      text: err.message || String(err),
    });
  });

  page.on("response", (res) => {
    if (res.status() >= 400) {
      const req = res.request();
      failedRequests.push({
        viewport,
        url: res.url(),
        method: req.method(),
        status: res.status(),
        statusText: res.statusText(),
        resourceType: req.resourceType(),
      });
    }
  });

  page.on("requestfailed", (req) => {
    const failure = req.failure();
    // Ignore benign aborted navigations/prefetches unless they are main document or asset failures
    if (failure?.errorText === "net::ERR_ABORTED") return;
    failedRequests.push({
      viewport,
      url: req.url(),
      method: req.method(),
      status: 0,
      statusText: failure?.errorText ?? "requestfailed",
      resourceType: req.resourceType(),
    });
  });
}

function validateTargetUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}". Expected an http://, https://, or file:// URL.`);
  }
  if (!["http:", "https:", "file:"].includes(parsed.protocol)) {
    throw new Error(
      `Unsupported URL protocol "${parsed.protocol}". Supported: http:, https:, file:.`,
    );
  }
  return parsed.toString();
}

/**
 * Launches headless Chromium, captures standardized desktop & mobile screenshots,
 * and runs deterministic DOM, network, console, overflow, broken-image, and blank-render probes.
 */
export async function captureStorefront(
  rawUrl: string,
  options: CaptureOptions = {},
): Promise<CaptureResult> {
  const url = validateTargetUrl(rawUrl);
  const timeoutMs = options.timeoutMs ?? 30_000;
  const settleMs = options.settleMs ?? 600;

  if (options.outDir) {
    await fs.mkdir(options.outDir, { recursive: true });
  }

  const consoleErrors: ConsoleErrorInfo[] = [];
  const failedRequests: FailedRequestInfo[] = [];

  const browser = await chromium.launch({ headless: true });

  try {
    // 1. Desktop capture (1440x900)
    const desktopContext = await browser.newContext({
      viewport: DESKTOP_VIEWPORT,
      deviceScaleFactor: 1,
    });
    const desktopPage = await desktopContext.newPage();
    attachErrorListeners(desktopPage, "desktop", consoleErrors, failedRequests);

    const desktopResponse = await desktopPage.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: timeoutMs,
    });
    await settlePage(desktopPage, settleMs);
    await scrollToLoadLazyImages(desktopPage);

    const desktopAboveFoldBuffer = await desktopPage.screenshot({
      type: "png",
      fullPage: false,
    });
    const desktopFullBuffer = await desktopPage.screenshot({
      type: "png",
      fullPage: true,
    });
    const desktopProbe = await runDomProbe(desktopPage, "desktop", DESKTOP_VIEWPORT.width);

    const finalUrl = desktopPage.url();
    const httpStatus = desktopResponse ? desktopResponse.status() : null;
    await desktopContext.close();

    // 2. Mobile capture (390x844 iPhone viewport)
    const mobileContext = await browser.newContext({
      viewport: MOBILE_VIEWPORT,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    });
    const mobilePage = await mobileContext.newPage();
    attachErrorListeners(mobilePage, "mobile", consoleErrors, failedRequests);

    await mobilePage.goto(url, {
      waitUntil: "domcontentloaded",
      timeout: timeoutMs,
    });
    await settlePage(mobilePage, settleMs);
    await scrollToLoadLazyImages(mobilePage);

    const mobileAboveFoldBuffer = await mobilePage.screenshot({
      type: "png",
      fullPage: false,
    });
    const mobileProbe = await runDomProbe(mobilePage, "mobile", MOBILE_VIEWPORT.width);
    await mobileContext.close();

    // 3. Persist standardized screenshots if outDir is provided
    let desktopAboveFoldPath: string | null = null;
    let desktopFullPath: string | null = null;
    let mobileAboveFoldPath: string | null = null;

    if (options.outDir) {
      desktopAboveFoldPath = path.join(options.outDir, "desktop_above_fold.png");
      desktopFullPath = path.join(options.outDir, "desktop_full.png");
      mobileAboveFoldPath = path.join(options.outDir, "mobile_above_fold.png");

      await Promise.all([
        fs.writeFile(desktopAboveFoldPath, desktopAboveFoldBuffer),
        fs.writeFile(desktopFullPath, desktopFullBuffer),
        fs.writeFile(mobileAboveFoldPath, mobileAboveFoldBuffer),
      ]);
    }

    // 4. Blank / empty render check
    const isDesktopTextSparse = desktopProbe.textLength < MIN_TEXT_LENGTH;
    const isMobileTextSparse = mobileProbe.textLength < MIN_TEXT_LENGTH;
    const isDesktopViewportUniform = isUniformBlankImage(desktopAboveFoldBuffer);
    const isMobileViewportUniform = isUniformBlankImage(mobileAboveFoldBuffer);

    const blankReasons: string[] = [];
    if (isDesktopTextSparse) {
      blankReasons.push(
        `Desktop rendered text length is ${desktopProbe.textLength} chars (< ${MIN_TEXT_LENGTH} minimum).`,
      );
    }
    if (isMobileTextSparse) {
      blankReasons.push(
        `Mobile rendered text length is ${mobileProbe.textLength} chars (< ${MIN_TEXT_LENGTH} minimum).`,
      );
    }
    if (isDesktopViewportUniform) {
      blankReasons.push("Desktop above-the-fold screenshot is a uniform blank viewport.");
    }
    if (isMobileViewportUniform) {
      blankReasons.push("Mobile above-the-fold screenshot is a uniform blank viewport.");
    }

    const blankRender: BlankRenderCheck = {
      isBlankRender: blankReasons.length > 0,
      desktopTextLength: desktopProbe.textLength,
      mobileTextLength: mobileProbe.textLength,
      isDesktopTextSparse,
      isMobileTextSparse,
      isDesktopViewportUniform,
      isMobileViewportUniform,
      reasons: blankReasons,
    };

    // Deduplicate broken images across desktop/mobile while preserving viewport context
    const brokenMap = new Map<string, BrokenImageInfo>();
    for (const img of [...desktopProbe.brokenImages, ...mobileProbe.brokenImages]) {
      const key = `${img.selectorHint}::${img.src}`;
      const existing = brokenMap.get(key);
      if (existing) {
        if (existing.viewport !== img.viewport) {
          existing.viewport = "both";
        }
      } else {
        brokenMap.set(key, { ...img });
      }
    }
    const brokenImages = Array.from(brokenMap.values());

    const metrics: DomHealthMetrics = {
      url,
      finalUrl,
      httpStatus,
      pageTitle: desktopProbe.title || mobileProbe.title,
      capturedAt: new Date().toISOString(),
      consoleErrors,
      failedRequests,
      desktopOverflow: desktopProbe.overflow,
      mobileOverflow: mobileProbe.overflow,
      totalImages: Math.max(desktopProbe.totalImages, mobileProbe.totalImages),
      brokenImages,
      blankRender,
    };

    return {
      metrics,
      screenshots: {
        desktopAboveFold: { path: desktopAboveFoldPath, buffer: desktopAboveFoldBuffer },
        desktopFull: { path: desktopFullPath, buffer: desktopFullBuffer },
        mobileAboveFold: { path: mobileAboveFoldPath, buffer: mobileAboveFoldBuffer },
      },
    };
  } finally {
    await browser.close();
  }
}
