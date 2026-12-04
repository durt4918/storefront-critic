#!/usr/bin/env node
import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { captureStorefront } from "./capture.js";
import {
  createVisionProviderFromEnv,
  evaluateStorefront,
  formatReportMarkdown,
} from "./critic.js";

interface CliArgs {
  url: string;
  outDir: string;
  timeoutMs: number;
  captureOnly: boolean;
  help: boolean;
}

function printUsage(): void {
  console.log(
    `
storefront-critic — Hostile visual QA auditor for e-commerce storefronts

Usage:
  npx tsx src/cli.ts <target-url> [options]

Options:
  --out, -o <dir>     Output directory for screenshots & reports (default: ./audit)
  --timeout <ms>      Page navigation timeout in ms (default: 30000)
  --capture-only      Capture screenshots and DOM health probes without calling a Vision LLM
  --help, -h          Show this help message

Exit codes:
  0  Audit passed the Ship Gate (overallScore >= 8.5 and 0 hard fails), or --capture-only succeeded
  1  Configuration, network, or runtime error
  2  Audit completed, but storefront FAILED the Ship Gate

Environment (.env):
  VISION_PROVIDER     "gemini" or "openai" (auto-detected if omitted)
  GEMINI_API_KEY      API key for @google/genai (default model: gemini-3.5-flash-lite)
  OPENAI_API_KEY      API key for openai (default model: gpt-4o)
`.trim(),
  );
}

function parseArgs(argv: string[]): CliArgs {
  let url = "";
  let outDir = "./audit";
  let timeoutMs = 30_000;
  let captureOnly = false;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--capture-only") {
      captureOnly = true;
    } else if (arg === "--out" || arg === "-o") {
      const next = argv[++i];
      if (!next) {
        throw new Error(`Missing directory value after ${arg}`);
      }
      outDir = next;
    } else if (arg.startsWith("--out=")) {
      outDir = arg.slice("--out=".length);
    } else if (arg === "--timeout") {
      const next = argv[++i];
      const parsed = Number(next);
      if (!next || !Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --timeout value: "${next ?? ""}"`);
      }
      timeoutMs = parsed;
    } else if (arg.startsWith("--timeout=")) {
      const parsed = Number(arg.slice("--timeout=".length));
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`Invalid --timeout value: "${arg}"`);
      }
      timeoutMs = parsed;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else if (!url) {
      url = arg;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }

  return { url, outDir, timeoutMs, captureOnly, help };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  if (args.help || !args.url) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  const resolvedOutDir = path.resolve(args.outDir);

  // Fail fast on missing Vision LLM credentials before launching Chromium
  const provider = args.captureOnly ? null : createVisionProviderFromEnv();

  console.log(`[storefront-critic] Capturing ${args.url} -> ${resolvedOutDir}`);
  const capture = await captureStorefront(args.url, {
    outDir: resolvedOutDir,
    timeoutMs: args.timeoutMs,
  });

  console.log(
    `[storefront-critic] Capture complete: ` +
      `blank=${capture.metrics.blankRender.isBlankRender}, ` +
      `brokenImgs=${capture.metrics.brokenImages.length}/${capture.metrics.totalImages}, ` +
      `mobileOverflow=${capture.metrics.mobileOverflow.overflowPx}px, ` +
      `consoleErrors=${capture.metrics.consoleErrors.length}, ` +
      `failedReqs=${capture.metrics.failedRequests.length}`,
  );

  if (args.captureOnly || !provider) {
    const metricsPath = path.join(resolvedOutDir, "dom_health.json");
    await fs.writeFile(metricsPath, JSON.stringify(capture.metrics, null, 2) + "\n", "utf8");
    console.log(`[storefront-critic] Wrote DOM telemetry to ${metricsPath}`);
    return;
  }

  console.log(
    `[storefront-critic] Evaluating screenshots with ${provider.name} (${provider.model})...`,
  );
  const report = await evaluateStorefront(capture, { provider });

  const reportJsonPath = path.join(resolvedOutDir, "report.json");
  const reportMdPath = path.join(resolvedOutDir, "report.md");

  await Promise.all([
    fs.writeFile(reportJsonPath, JSON.stringify(report, null, 2) + "\n", "utf8"),
    fs.writeFile(reportMdPath, formatReportMarkdown(report), "utf8"),
  ]);

  const gateLabel = report.passedShipGate ? "PASS" : "FAIL";
  console.log("");
  console.log(`==================================================`);
  console.log(`  SHIP GATE: ${gateLabel}   |   SCORE: ${report.overallScore.toFixed(1)} / 10.0`);
  console.log(`  HARD FAILS: ${report.hardFails.length}  |   DEFECT TICKETS: ${report.defectTickets.length}`);
  console.log(`==================================================`);
  console.log(`  JSON Report: ${reportJsonPath}`);
  console.log(`  MD Summary:  ${reportMdPath}`);
  console.log("");

  if (!report.passedShipGate) {
    process.exit(2);
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`[storefront-critic] Error: ${message}`);
  process.exit(1);
});
