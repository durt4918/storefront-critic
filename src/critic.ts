import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import { z } from "zod";
import type { CaptureResult, DomHealthMetrics } from "./capture.js";

export const CategoryScoreSchema = z.object({
  score: z.number().min(0).max(2),
  rationale: z.string().min(1),
});

export const CategoryScoresSchema = z.object({
  aboveTheFoldClarity: CategoryScoreSchema,
  visualHierarchyTypography: CategoryScoreSchema,
  mobileResponsivenessTapTargets: CategoryScoreSchema,
  productImageryTrustSignals: CategoryScoreSchema,
  ctaVisibilityConversionFriction: CategoryScoreSchema,
});

export const DefectTicketSchema = z.object({
  severity: z.enum(["critical", "high", "medium", "low"]),
  viewport: z.enum(["desktop", "mobile", "both"]),
  selectorOrArea: z.string().min(1),
  issue: z.string().min(1),
  suggestedFix: z.string().min(1),
});

export const LlmEvaluationSchema = z.object({
  summary: z.string().min(1),
  overallScore: z.number().min(0).max(10),
  passedShipGate: z.boolean(),
  hardFails: z.array(z.string().min(1)),
  categoryScores: CategoryScoresSchema,
  defectTickets: z.array(DefectTicketSchema),
});

export const DomHealthSummarySchema = z.object({
  finalUrl: z.string(),
  httpStatus: z.number().nullable(),
  pageTitle: z.string(),
  consoleErrorCount: z.number().int().nonnegative(),
  failedRequestCount: z.number().int().nonnegative(),
  desktopHorizontalOverflowPx: z.number().nonnegative(),
  mobileHorizontalOverflowPx: z.number().nonnegative(),
  totalImages: z.number().int().nonnegative(),
  brokenImageCount: z.number().int().nonnegative(),
  isBlankRender: z.boolean(),
  blankRenderReasons: z.array(z.string()),
});

export const AuditReportSchema = z.object({
  url: z.string().min(1),
  auditedAt: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  overallScore: z.number().min(0).max(10),
  passedShipGate: z.boolean(),
  hardFails: z.array(z.string().min(1)),
  categoryScores: CategoryScoresSchema,
  defectTickets: z.array(DefectTicketSchema),
  summary: z.string().min(1),
  domHealth: DomHealthSummarySchema,
});

export type CategoryScore = z.infer<typeof CategoryScoreSchema>;
export type CategoryScores = z.infer<typeof CategoryScoresSchema>;
export type DefectTicket = z.infer<typeof DefectTicketSchema>;
export type LlmEvaluation = z.infer<typeof LlmEvaluationSchema>;
export type AuditReport = z.infer<typeof AuditReportSchema>;

export interface VisionEvaluationInput {
  systemPrompt: string;
  userPrompt: string;
  images: Array<{
    label: string;
    mimeType: "image/png";
    data: Buffer;
  }>;
}

export interface VisionProvider {
  readonly name: string;
  readonly model: string;
  evaluate(input: VisionEvaluationInput): Promise<unknown>;
}

const HARD_FAIL_SCORE_CAP = 4.0;
const SHIP_GATE_MIN_SCORE = 8.5;

const HOSTILE_RUBRIC_SYSTEM_PROMPT = `You are Storefront Critic — a hostile, senior e-commerce conversion designer and visual QA auditor.
You are COMPLETELY STATELESS. You did not build this page, you have zero attachment to it, and you do not give participation trophies.

SCORING PHILOSOPHY:
- Start at 0.0 / 10.0. The storefront must EARN every tenth of a point through clear visual evidence in the screenshots and DOM telemetry.
- Be skeptical, specific, and evidence-based. Cite concrete visual defects (viewport, area/selector, what is broken, and an actionable CSS/HTML/content fix).

AUTOMATIC HARD FAILS (if ANY is present, add a concise entry to "hardFails" and cap "overallScore" at 4.0/10):
1. Blank or empty render (sparse text < 50 chars, uniform blank viewport, or skeleton/spinner-only page).
2. Broken images (any visible <img> with naturalWidth === 0, broken image icon, or empty broken media box).
3. Horizontal overflow on mobile (documentElement.scrollWidth > window.innerWidth on the 390x844 mobile viewport).
4. Overlapping or clipped text or buttons (elements colliding, truncated headings/CTAs, unreadable text overlap).
5. Missing or invisible primary CTA above the fold (no clear, visible, high-contrast call-to-action button on desktop 1440x900 or mobile 390x844).
6. Console errors or 4xx/5xx runtime failures that visibly break rendering, assets, or layout.

SCORING CATEGORIES (0.0 to 2.0 points each; 10.0 max total):
1. aboveTheFoldClarity — Above-the-Fold Clarity & Value Prop: Can a first-time visitor immediately understand what is being sold, for whom, and why it matters within 3 seconds on both desktop and mobile?
2. visualHierarchyTypography — Visual Hierarchy & Typography Polish: Clean grid alignment, spacing rhythm, readable type scale, strong contrast, no generic AI template clutter or awkward wrapping.
3. mobileResponsivenessTapTargets — Mobile Responsiveness & Tap Targets: Clean 390x844 layout, zero horizontal overflow, generous tap targets (>= 44px), legible text without pinch-zooming.
4. productImageryTrustSignals — Product Imagery & Trust Signals: Authentic, crisp, non-broken product visuals, pricing clarity, reviews/guarantees/shipping/brand credibility cues.
5. ctaVisibilityConversionFriction — CTA Visibility & Conversion Friction: Unmistakable primary CTA above the fold, strong button contrast, low friction to browse/buy, no competing visual noise.

SHIP GATE:
- passedShipGate is TRUE ONLY IF overallScore >= 8.5 AND hardFails is empty ([]).

OUTPUT CONTRACT:
Return ONLY valid JSON (no markdown code fences, no commentary outside JSON) with this exact structure:
{
  "summary": "2-4 sentence ruthless executive assessment of the storefront.",
  "overallScore": 0.0,
  "passedShipGate": false,
  "hardFails": ["Short description of each hard fail, or empty array []"],
  "categoryScores": {
    "aboveTheFoldClarity": { "score": 0.0, "rationale": "..." },
    "visualHierarchyTypography": { "score": 0.0, "rationale": "..." },
    "mobileResponsivenessTapTargets": { "score": 0.0, "rationale": "..." },
    "productImageryTrustSignals": { "score": 0.0, "rationale": "..." },
    "ctaVisibilityConversionFriction": { "score": 0.0, "rationale": "..." }
  },
  "defectTickets": [
    {
      "severity": "critical" | "high" | "medium" | "low",
      "viewport": "desktop" | "mobile" | "both",
      "selectorOrArea": "e.g., header nav / .hero-cta / mobile product grid",
      "issue": "Concrete description of the visual or DOM defect.",
      "suggestedFix": "Specific code, CSS, or content change to fix it."
    }
  ]
}`;

function buildUserPrompt(metrics: DomHealthMetrics): string {
  const telemetry = {
    url: metrics.url,
    finalUrl: metrics.finalUrl,
    httpStatus: metrics.httpStatus,
    pageTitle: metrics.pageTitle,
    blankRender: metrics.blankRender,
    desktopOverflow: metrics.desktopOverflow,
    mobileOverflow: metrics.mobileOverflow,
    totalImages: metrics.totalImages,
    brokenImages: metrics.brokenImages.slice(0, 15),
    consoleErrors: metrics.consoleErrors.slice(0, 15),
    failedRequests: metrics.failedRequests.slice(0, 15),
  };

  return [
    "Audit the attached 3 standardized screenshots of this storefront:",
    "1. desktop_above_fold.png (1440x900)",
    "2. desktop_full.png (1440x900 full page)",
    "3. mobile_above_fold.png (390x844 iPhone viewport)",
    "",
    "Deterministic Playwright DOM & network probe telemetry:",
    JSON.stringify(telemetry, null, 2),
    "",
    "Apply the hostile e-commerce rubric strictly and return ONLY the JSON object.",
  ].join("\n");
}

function parseJsonResponse(rawText: string, providerName: string): unknown {
  const trimmed = rawText.trim();
  const unwrapped = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(unwrapped);
  } catch (err) {
    throw new Error(
      `Failed to parse JSON response from ${providerName}: ${(err as Error).message}\nRaw output (first 500 chars): ${trimmed.slice(0, 500)}`,
    );
  }
}

export class GeminiVisionProvider implements VisionProvider {
  readonly name = "gemini";
  readonly model: string;
  private readonly client: GoogleGenAI;

  constructor(apiKey: string, model = "gemini-3.5-flash-lite") {
    this.model = model;
    this.client = new GoogleGenAI({ apiKey });
  }

  async evaluate(input: VisionEvaluationInput): Promise<unknown> {
    const parts: Array<
      | { text: string }
      | { inlineData: { mimeType: string; data: string } }
    > = [{ text: input.userPrompt }];

    for (const img of input.images) {
      parts.push({ text: `Screenshot: ${img.label}` });
      parts.push({
        inlineData: {
          mimeType: img.mimeType,
          data: img.data.toString("base64"),
        },
      });
    }

    const response = await this.client.models.generateContent({
      model: this.model,
      contents: [{ role: "user", parts }],
      config: {
        systemInstruction: input.systemPrompt,
        responseMimeType: "application/json",
        temperature: 0.1,
      },
    });

    const text = response.text;
    if (!text) {
      throw new Error("Gemini returned an empty response body.");
    }

    return parseJsonResponse(text, this.name);
  }
}

export class OpenAIVisionProvider implements VisionProvider {
  readonly name = "openai";
  readonly model: string;
  private readonly client: OpenAI;

  constructor(apiKey: string, model = "gpt-4o") {
    this.model = model;
    this.client = new OpenAI({ apiKey });
  }

  async evaluate(input: VisionEvaluationInput): Promise<unknown> {
    const userContent: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [
      { type: "text", text: input.userPrompt },
    ];

    for (const img of input.images) {
      userContent.push({ type: "text", text: `Screenshot: ${img.label}` });
      userContent.push({
        type: "image_url",
        image_url: {
          url: `data:${img.mimeType};base64,${img.data.toString("base64")}`,
          detail: "high",
        },
      });
    }

    const response = await this.client.chat.completions.create({
      model: this.model,
      temperature: 0.1,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: input.systemPrompt },
        { role: "user", content: userContent },
      ],
    });

    const text = response.choices[0]?.message?.content;
    if (!text) {
      throw new Error("OpenAI returned an empty response body.");
    }

    return parseJsonResponse(text, this.name);
  }
}

export function createVisionProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): VisionProvider {
  const configured = env.VISION_PROVIDER?.trim().toLowerCase();
  const geminiKey = env.GEMINI_API_KEY?.trim();
  const openaiKey = env.OPENAI_API_KEY?.trim();

  if (configured === "gemini") {
    if (!geminiKey) {
      throw new Error(
        "VISION_PROVIDER is set to 'gemini', but GEMINI_API_KEY is missing. Copy .env.example to .env and set GEMINI_API_KEY.",
      );
    }
    return new GeminiVisionProvider(geminiKey, env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite");
  }

  if (configured === "openai") {
    if (!openaiKey) {
      throw new Error(
        "VISION_PROVIDER is set to 'openai', but OPENAI_API_KEY is missing. Copy .env.example to .env and set OPENAI_API_KEY.",
      );
    }
    return new OpenAIVisionProvider(openaiKey, env.OPENAI_MODEL?.trim() || "gpt-4o");
  }

  if (configured && configured !== "") {
    throw new Error(
      `Unsupported VISION_PROVIDER="${configured}". Expected "gemini" or "openai".`,
    );
  }

  if (geminiKey) {
    return new GeminiVisionProvider(geminiKey, env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite");
  }

  if (openaiKey) {
    return new OpenAIVisionProvider(openaiKey, env.OPENAI_MODEL?.trim() || "gpt-4o");
  }

  throw new Error(
    "No Vision LLM API key configured. Set GEMINI_API_KEY or OPENAI_API_KEY in your environment (see .env.example).",
  );
}

function roundTenth(value: number): number {
  return Math.round(value * 10) / 10;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function hasMatchingEntry(items: string[], pattern: RegExp): boolean {
  return items.some((item) => pattern.test(item));
}

/**
 * Deterministically enforces objective DOM hard fails, category score summation,
 * the 4.0/10 hard-fail cap, and the >= 8.5 + 0 hard-fails ship gate.
 */
export function enforceRubricInvariants(
  llmEval: LlmEvaluation,
  metrics: DomHealthMetrics,
): LlmEvaluation {
  const hardFails = [...llmEval.hardFails];
  const defectTickets = [...llmEval.defectTickets];

  if (metrics.blankRender.isBlankRender) {
    if (!hasMatchingEntry(hardFails, /blank|empty\s*render|uniform/i)) {
      hardFails.push(`Blank/empty render detected: ${metrics.blankRender.reasons.join(" ")}`);
    }
    if (!defectTickets.some((t) => /blank|empty\s*render|uniform/i.test(t.issue))) {
      defectTickets.unshift({
        severity: "critical",
        viewport: "both",
        selectorOrArea: "document.body",
        issue: `Page failed blank-render check: ${metrics.blankRender.reasons.join(" ")}`,
        suggestedFix:
          "Fix the application bootstrap/runtime crash so storefront copy, hero imagery, and primary CTA render visibly on initial load.",
      });
    }
  }

  if (metrics.brokenImages.length > 0) {
    if (!hasMatchingEntry(hardFails, /broken\s*image|naturalWidth/i)) {
      hardFails.push(
        `Broken images detected: ${metrics.brokenImages.length} visible <img> element(s) failed to load (naturalWidth === 0).`,
      );
    }
    if (!defectTickets.some((t) => /broken\s*image|naturalWidth|failed to load/i.test(t.issue))) {
      const sample = metrics.brokenImages
        .slice(0, 3)
        .map((img) => `${img.selectorHint} (${img.src})`)
        .join(", ");
      defectTickets.unshift({
        severity: "critical",
        viewport: "both",
        selectorOrArea: metrics.brokenImages[0]?.selectorHint || "img",
        issue: `${metrics.brokenImages.length} visible image(s) failed to load: ${sample}.`,
        suggestedFix:
          "Replace broken asset URLs with valid hosted images, verify CORS/paths, and add explicit width/height attributes.",
      });
    }
  }

  if (metrics.mobileOverflow.hasHorizontalOverflow) {
    if (!hasMatchingEntry(hardFails, /overflow|horizontal/i)) {
      hardFails.push(
        `Horizontal overflow on mobile: scrollWidth (${metrics.mobileOverflow.scrollWidth}px) exceeds viewport (${metrics.mobileOverflow.innerWidth}px) by ${metrics.mobileOverflow.overflowPx}px.`,
      );
    }
    if (
      !defectTickets.some(
        (t) =>
          (t.viewport === "mobile" || t.viewport === "both") &&
          /overflow|horizontal|scrollWidth/i.test(t.issue),
      )
    ) {
      defectTickets.unshift({
        severity: "critical",
        viewport: "mobile",
        selectorOrArea: "document.documentElement",
        issue: `Mobile viewport overflows horizontally by ${metrics.mobileOverflow.overflowPx}px (${metrics.mobileOverflow.scrollWidth}px vs ${metrics.mobileOverflow.innerWidth}px).`,
        suggestedFix:
          "Constrain wide containers/images with max-width: 100%, replace fixed pixel widths with responsive grids/flex wrapping, and eliminate off-canvas overflow.",
      });
    }
  }

  if (metrics.httpStatus !== null && metrics.httpStatus >= 400) {
    if (!hasMatchingEntry(hardFails, /http\s*4\d\d|http\s*5\d\d|4xx|5xx|status/i)) {
      hardFails.push(`Primary document returned HTTP ${metrics.httpStatus}.`);
    }
  }

  const normalizedCategories: CategoryScores = {
    aboveTheFoldClarity: {
      ...llmEval.categoryScores.aboveTheFoldClarity,
      score: roundTenth(clamp(llmEval.categoryScores.aboveTheFoldClarity.score, 0, 2)),
    },
    visualHierarchyTypography: {
      ...llmEval.categoryScores.visualHierarchyTypography,
      score: roundTenth(clamp(llmEval.categoryScores.visualHierarchyTypography.score, 0, 2)),
    },
    mobileResponsivenessTapTargets: {
      ...llmEval.categoryScores.mobileResponsivenessTapTargets,
      score: roundTenth(clamp(llmEval.categoryScores.mobileResponsivenessTapTargets.score, 0, 2)),
    },
    productImageryTrustSignals: {
      ...llmEval.categoryScores.productImageryTrustSignals,
      score: roundTenth(clamp(llmEval.categoryScores.productImageryTrustSignals.score, 0, 2)),
    },
    ctaVisibilityConversionFriction: {
      ...llmEval.categoryScores.ctaVisibilityConversionFriction,
      score: roundTenth(clamp(llmEval.categoryScores.ctaVisibilityConversionFriction.score, 0, 2)),
    },
  };

  const rawTotal = roundTenth(
    normalizedCategories.aboveTheFoldClarity.score +
      normalizedCategories.visualHierarchyTypography.score +
      normalizedCategories.mobileResponsivenessTapTargets.score +
      normalizedCategories.productImageryTrustSignals.score +
      normalizedCategories.ctaVisibilityConversionFriction.score,
  );

  const overallScore =
    hardFails.length > 0 ? roundTenth(Math.min(rawTotal, HARD_FAIL_SCORE_CAP)) : rawTotal;

  const passedShipGate = overallScore >= SHIP_GATE_MIN_SCORE && hardFails.length === 0;

  return {
    summary: llmEval.summary,
    overallScore,
    passedShipGate,
    hardFails,
    categoryScores: normalizedCategories,
    defectTickets,
  };
}

export interface EvaluateStorefrontOptions {
  /** Optional provider override (defaults to environment-configured Gemini or OpenAI provider). */
  provider?: VisionProvider;
}

/**
 * Evaluates captured screenshots and DOM health metrics with a stateless Vision LLM,
 * strictly validates the output with Zod, and enforces rubric invariants.
 */
export async function evaluateStorefront(
  capture: CaptureResult,
  options: EvaluateStorefrontOptions = {},
): Promise<AuditReport> {
  const provider = options.provider ?? createVisionProviderFromEnv();

  const rawResult = await provider.evaluate({
    systemPrompt: HOSTILE_RUBRIC_SYSTEM_PROMPT,
    userPrompt: buildUserPrompt(capture.metrics),
    images: [
      {
        label: "desktop_above_fold.png (1440x900)",
        mimeType: "image/png",
        data: capture.screenshots.desktopAboveFold.buffer,
      },
      {
        label: "desktop_full.png (1440x900 full page)",
        mimeType: "image/png",
        data: capture.screenshots.desktopFull.buffer,
      },
      {
        label: "mobile_above_fold.png (390x844 iPhone viewport)",
        mimeType: "image/png",
        data: capture.screenshots.mobileAboveFold.buffer,
      },
    ],
  });

  const parsedLlmEval = LlmEvaluationSchema.parse(rawResult);
  const enforced = enforceRubricInvariants(parsedLlmEval, capture.metrics);

  const report: AuditReport = {
    url: capture.metrics.url,
    auditedAt: capture.metrics.capturedAt,
    provider: provider.name,
    model: provider.model,
    overallScore: enforced.overallScore,
    passedShipGate: enforced.passedShipGate,
    hardFails: enforced.hardFails,
    categoryScores: enforced.categoryScores,
    defectTickets: enforced.defectTickets,
    summary: enforced.summary,
    domHealth: {
      finalUrl: capture.metrics.finalUrl,
      httpStatus: capture.metrics.httpStatus,
      pageTitle: capture.metrics.pageTitle,
      consoleErrorCount: capture.metrics.consoleErrors.length,
      failedRequestCount: capture.metrics.failedRequests.length,
      desktopHorizontalOverflowPx: capture.metrics.desktopOverflow.overflowPx,
      mobileHorizontalOverflowPx: capture.metrics.mobileOverflow.overflowPx,
      totalImages: capture.metrics.totalImages,
      brokenImageCount: capture.metrics.brokenImages.length,
      isBlankRender: capture.metrics.blankRender.isBlankRender,
      blankRenderReasons: capture.metrics.blankRender.reasons,
    },
  };

  return AuditReportSchema.parse(report);
}

/**
 * Formats a validated AuditReport into a crisp human-readable Markdown summary (`report.md`).
 */
export function formatReportMarkdown(report: AuditReport): string {
  const gateBadge = report.passedShipGate ? "PASS" : "FAIL";
  const categoryRows: Array<[string, CategoryScore]> = [
    ["1. Above-the-Fold Clarity & Value Prop", report.categoryScores.aboveTheFoldClarity],
    ["2. Visual Hierarchy & Typography Polish", report.categoryScores.visualHierarchyTypography],
    ["3. Mobile Responsiveness & Tap Targets", report.categoryScores.mobileResponsivenessTapTargets],
    ["4. Product Imagery & Trust Signals", report.categoryScores.productImageryTrustSignals],
    ["5. CTA Visibility & Conversion Friction", report.categoryScores.ctaVisibilityConversionFriction],
  ];

  const lines: string[] = [
    `# Storefront Critic Audit Report`,
    "",
    `- **Target URL:** ${report.url}`,
    `- **Ship Gate:** **${gateBadge}** (requires \`>= 8.5 / 10\` and \`0\` hard fails)`,
    `- **Overall Score:** **${report.overallScore.toFixed(1)} / 10.0**`,
    `- **Evaluator:** \`${report.provider}\` (\`${report.model}\`)`,
    `- **Audited At:** ${report.auditedAt}`,
    "",
    `## Executive Summary`,
    "",
    report.summary,
    "",
    `## Hard Fails (${report.hardFails.length})`,
    "",
  ];

  if (report.hardFails.length === 0) {
    lines.push("None detected.");
  } else {
    for (const fail of report.hardFails) {
      lines.push(`- **HARD FAIL:** ${fail}`);
    }
  }

  lines.push(
    "",
    `## Category Breakdown`,
    "",
    `| Category | Score | Rationale |`,
    `| --- | :---: | --- |`,
  );

  for (const [label, entry] of categoryRows) {
    const safeRationale = entry.rationale.replace(/\|/g, "\\|").replace(/\n+/g, " ");
    lines.push(`| ${label} | ${entry.score.toFixed(1)} / 2.0 | ${safeRationale} |`);
  }

  lines.push(
    "",
    `## Automated DOM & Network Health`,
    "",
    `| Signal | Value |`,
    `| --- | --- |`,
    `| HTTP Status | ${report.domHealth.httpStatus ?? "N/A"} |`,
    `| Blank / Empty Render | ${report.domHealth.isBlankRender ? "YES (FAIL)" : "No"} |`,
    `| Broken Images (\`naturalWidth === 0\`) | ${report.domHealth.brokenImageCount} / ${report.domHealth.totalImages} |`,
    `| Mobile Horizontal Overflow | ${report.domHealth.mobileHorizontalOverflowPx}px |`,
    `| Desktop Horizontal Overflow | ${report.domHealth.desktopHorizontalOverflowPx}px |`,
    `| Console / Page Errors | ${report.domHealth.consoleErrorCount} |`,
    `| Failed Requests (HTTP >= 400 / network) | ${report.domHealth.failedRequestCount} |`,
    "",
    `## Defect Tickets (${report.defectTickets.length})`,
    "",
  );

  if (report.defectTickets.length === 0) {
    lines.push("No defects reported.");
  } else {
    report.defectTickets.forEach((ticket, idx) => {
      lines.push(
        `### ${idx + 1}. [${ticket.severity.toUpperCase()}] ${ticket.selectorOrArea} (${ticket.viewport})`,
        "",
        `- **Issue:** ${ticket.issue}`,
        `- **Suggested Fix:** ${ticket.suggestedFix}`,
        "",
      );
    });
  }

  return lines.join("\n").trimEnd() + "\n";
}
