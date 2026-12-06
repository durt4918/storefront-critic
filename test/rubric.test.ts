// Tests for the deterministic part of the critic: whatever the vision LLM returns,
// enforceRubricInvariants must apply hard fails, the 4.0 cap and the 8.5 ship gate.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { DomHealthMetrics } from "../src/capture.js";
import { enforceRubricInvariants, type LlmEvaluation } from "../src/critic.js";

function cleanMetrics(overrides: Partial<DomHealthMetrics> = {}): DomHealthMetrics {
  return {
    url: "https://shop.example",
    finalUrl: "https://shop.example/",
    httpStatus: 200,
    pageTitle: "Shop",
    capturedAt: "2026-12-06T00:00:00Z",
    consoleErrors: [],
    failedRequests: [],
    desktopOverflow: { hasHorizontalOverflow: false, scrollWidth: 1440, innerWidth: 1440, overflowPx: 0 },
    mobileOverflow: { hasHorizontalOverflow: false, scrollWidth: 390, innerWidth: 390, overflowPx: 0 },
    totalImages: 12,
    brokenImages: [],
    blankRender: {
      isBlankRender: false,
      desktopTextLength: 2400,
      mobileTextLength: 2100,
      isDesktopTextSparse: false,
      isMobileTextSparse: false,
      isDesktopViewportUniform: false,
      isMobileViewportUniform: false,
      reasons: [],
    },
    ...overrides,
  };
}

// Each of the 5 categories is scored 0–2, so the total is out of 10.
function llmEval(scores: number[], extra: Partial<LlmEvaluation> = {}): LlmEvaluation {
  const [a, b, c, d, e] = scores;
  const cat = (score: number) => ({ score, rationale: "r" });
  return {
    summary: "s",
    overallScore: 10, // deliberately wrong: the function must recompute it
    passedShipGate: true, // deliberately wrong as well
    hardFails: [],
    categoryScores: {
      aboveTheFoldClarity: cat(a),
      visualHierarchyTypography: cat(b),
      mobileResponsivenessTapTargets: cat(c),
      productImageryTrustSignals: cat(d),
      ctaVisibilityConversionFriction: cat(e),
    },
    defectTickets: [],
    ...extra,
  };
}

test("clean page: score is the sum of categories and passes at >= 8.5", () => {
  const out = enforceRubricInvariants(llmEval([2, 1.8, 1.7, 1.6, 1.9]), cleanMetrics());
  assert.equal(out.overallScore, 9);
  assert.equal(out.passedShipGate, true);
  assert.deepEqual(out.hardFails, []);
});

test("overallScore from the LLM is ignored and recomputed", () => {
  const out = enforceRubricInvariants(llmEval([1, 1, 1, 1, 1]), cleanMetrics());
  assert.equal(out.overallScore, 5);
  assert.equal(out.passedShipGate, false);
});

test("8.4 with no hard fails still fails the ship gate", () => {
  const out = enforceRubricInvariants(llmEval([2, 2, 1.5, 1.5, 1.4]), cleanMetrics());
  assert.equal(out.overallScore, 8.4);
  assert.equal(out.passedShipGate, false);
});

test("category scores are clamped to 0–2 before summing", () => {
  const out = enforceRubricInvariants(llmEval([2.7, -1, 2, 2, 2]), cleanMetrics());
  assert.equal(out.categoryScores.aboveTheFoldClarity.score, 2);
  assert.equal(out.categoryScores.visualHierarchyTypography.score, 0);
  assert.equal(out.overallScore, 8);
});

test("broken images add a hard fail and cap a 9.6 page at 4.0", () => {
  const metrics = cleanMetrics({
    brokenImages: [{ viewport: "both", src: "/hero.png", alt: "", selectorHint: "img.hero" }],
  });
  const out = enforceRubricInvariants(llmEval([2, 2, 2, 1.8, 1.8]), metrics);
  assert.equal(out.overallScore, 4);
  assert.equal(out.passedShipGate, false);
  assert.equal(out.hardFails.length, 1);
  assert.match(out.hardFails[0], /Broken images/);
  assert.equal(out.defectTickets[0].severity, "critical");
});

test("mobile horizontal overflow is a hard fail", () => {
  const metrics = cleanMetrics({
    mobileOverflow: { hasHorizontalOverflow: true, scrollWidth: 520, innerWidth: 390, overflowPx: 130 },
  });
  const out = enforceRubricInvariants(llmEval([2, 2, 2, 2, 2]), metrics);
  assert.equal(out.overallScore, 4);
  assert.match(out.hardFails.join(" "), /130px/);
});

test("HTTP 5xx on the document is a hard fail", () => {
  const out = enforceRubricInvariants(llmEval([2, 2, 2, 2, 2]), cleanMetrics({ httpStatus: 503 }));
  assert.equal(out.passedShipGate, false);
  assert.match(out.hardFails.join(" "), /HTTP 503/);
});

test("a low score is not raised by the cap", () => {
  const out = enforceRubricInvariants(llmEval([0.5, 0.5, 0.5, 0.5, 0.5]), cleanMetrics({ httpStatus: 404 }));
  assert.equal(out.overallScore, 2.5);
});

test("a hard fail the LLM already reported is not duplicated", () => {
  const metrics = cleanMetrics({
    brokenImages: [{ viewport: "both", src: "/a.png", alt: "", selectorHint: "img" }],
  });
  const out = enforceRubricInvariants(
    llmEval([2, 2, 2, 2, 2], { hardFails: ["Broken image in the hero section"] }),
    metrics,
  );
  assert.equal(out.hardFails.length, 1);
});
