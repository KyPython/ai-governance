/**
 * Ordered `$GITHUB_STEP_SUMMARY` Markdown renderer and `::warning::` annotation
 * formatter for `accessibility.reusable.yml` and `diff-hygiene.reusable.yml`.
 * Pure ESM, zero external npm dependencies.
 *
 * Implements A11Y-1.9 and A11Y-1.10.
 */

/**
 * Canonical section titles in strict fixed order (`A11Y-1.10`).
 * @type {readonly string[]}
 */
export const SUMMARY_SECTIONS = Object.freeze([
  "Verdict and completeness",
  "Per-URL axe and Lighthouse results",
  "Stage errors",
  "Active exemptions",
  "Artifact reference",
]);

const LIGHTHOUSE_MIN_SCORE = 0.95;
const DEFAULT_HUNK_LINE_THRESHOLD = 400;
const DEFAULT_FILE_COUNT_THRESHOLD = 30;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CONTROL_CHARS_EXCEPT_CRLF_TAB_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const WORKFLOW_CMD_PAIR_RE = /::([a-zA-Z0-9_-]+(?:\s+[^:\r\n]*)?)::/g;
const BARE_WORKFLOW_CMD_RE = /:{2,}\s*(error|warning|notice|debug|group|endgroup|add-mask|stop-commands|save-state|set-output|set-env|add-path|echo)\b/gi;
const PENDING_MANUAL_STATES = new Set([
  "pending",
  "blocking",
  "in_progress",
  "action_required",
  "unverified",
  "unverifiable",
  "unverifiable_approver",
]);
const RESOLVED_MANUAL_STATES = new Set(["verified", "success", "na", "n/a", "not-applicable"]);

/**
 * Parse a finite numeric value without coercing `null`, `""`, or `boolean` to `0`.
 * @param {unknown} value
 * @returns {number | null}
 */
function toFiniteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Strip ANSI escape sequences and unsafe C0/DEL control bytes while keeping
 * CR/LF and tab for context-specific escaping.
 * @param {unknown} value
 * @returns {string}
 */
function sanitizeControlChars(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_ESCAPE_RE, "")
    .replace(CONTROL_CHARS_EXCEPT_CRLF_TAB_RE, "");
}

/**
 * Escape untrusted text for `$GITHUB_STEP_SUMMARY` Markdown prose and lists.
 * Collapses newlines/tabs, escapes `&`, `<`, `>`, `|`, backticks, `[` / `]`,
 * and neutralizes `::` workflow command sequences (`A11Y-1.9`).
 * @param {unknown} value
 * @returns {string}
 */
export function escapeMarkdownText(value) {
  const clean = sanitizeControlChars(value).replace(/[\r\n\t]+/g, " ");
  return clean
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "&#124;")
    .replace(/`/g, "&#96;")
    .replace(/\[/g, "&#91;")
    .replace(/\]/g, "&#93;")
    .replace(/:{2,}/g, (match) => "&#58;".repeat(match.length));
}

/**
 * Escape untrusted text for a single Markdown table cell (`A11Y-1.9`).
 * @param {unknown} value
 * @returns {string}
 */
export function escapeTableCell(value) {
  return escapeMarkdownText(value);
}

/**
 * Escape untrusted text for GitHub Actions workflow command data (`::warning::...`).
 * Neutralizes embedded workflow command sequences and URL-escapes `%`, `\r`, `\n`
 * as `%25`, `%0D`, `%0A` (`A11Y-1.9`).
 * @param {unknown} value
 * @returns {string}
 */
export function escapeAnnotationValue(value) {
  const clean = sanitizeControlChars(value).replace(/\t/g, " ");
  const neutralized = clean
    .replace(WORKFLOW_CMD_PAIR_RE, (_, cmd) => `[${cmd.trim()}] `)
    .replace(BARE_WORKFLOW_CMD_RE, (_, cmd) => `[${cmd.trim()}]`)
    .replace(/:{2,}/g, ": :");
  return neutralized
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

/**
 * Format a single-line GitHub Actions `::warning::` annotation with untrusted text escaped (`A11Y-1.9`).
 * @param {unknown} message
 * @returns {string}
 */
export function formatWarningAnnotation(message) {
  return `::warning::${escapeAnnotationValue(message)}`;
}

/**
 * Normalize an incoming mode identifier cleanly without prototype lookup.
 * @param {unknown} rawMode
 * @returns {"ui" | "no-ui" | "undeclared" | "diff-hygiene"}
 */
function normalizeMode(rawMode) {
  switch (String(rawMode || "").trim().toLowerCase()) {
    case "ui":
    case "ui:true":
      return "ui";
    case "no-ui":
    case "ui:false":
      return "no-ui";
    case "undeclared":
      return "undeclared";
    case "diff-hygiene":
      return "diff-hygiene";
    default:
      return "undeclared";
  }
}

/**
 * Build a human-readable inapplicable label for non-UI / diff-hygiene / undeclared runs.
 * @param {"ui" | "no-ui" | "undeclared" | "diff-hygiene"} mode
 * @param {string} detail
 * @returns {string}
 */
function inapplicableMarker(mode, detail) {
  return `Not applicable (${mode}: ${detail}).`;
}

/**
 * Collect aggregated moderate and minor axe findings for a URL row using a prototype-safe Map.
 * @param {object} axe
 * @returns {Array<{ impact: "moderate" | "minor", id: string, count: number }>}
 */
function collectUrlAdvisoryFindings(axe) {
  if (!axe || typeof axe !== "object") return [];
  const counts = new Map();
  const addFrom = (list, fallbackImpact) => {
    if (!Array.isArray(list)) return;
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const rawImpact = String(entry.impact || fallbackImpact || "").toLowerCase();
      if (rawImpact !== "moderate" && rawImpact !== "minor") continue;
      const id = String(entry.id || "unknown-rule");
      const parsedCount = toFiniteNumber(entry.count);
      const count =
        parsedCount !== null && parsedCount > 0
          ? parsedCount
          : Array.isArray(entry.nodes) && entry.nodes.length > 0
            ? entry.nodes.length
            : 1;
      const key = `${rawImpact}\0${id}`;
      const existing = counts.get(key);
      if (existing) {
        existing.count += count;
      } else {
        counts.set(key, { impact: rawImpact, id, count });
      }
    }
  };
  const hasSummarized =
    (Array.isArray(axe.moderateFindings) && axe.moderateFindings.length > 0) ||
    (Array.isArray(axe.minorFindings) && axe.minorFindings.length > 0);
  if (hasSummarized) {
    addFrom(axe.moderateFindings, "moderate");
    addFrom(axe.minorFindings, "minor");
  } else if (Array.isArray(axe.findings) && axe.findings.length > 0) {
    addFrom(axe.findings, "");
  } else if (Array.isArray(axe.violations) && axe.violations.length > 0) {
    addFrom(axe.violations, "");
  }
  return Array.from(counts.values());
}

/**
 * Format moderate and minor rule findings for a single URL cell.
 * @param {object} axe
 * @returns {string}
 */
function formatAdvisoryRules(axe) {
  const findings = collectUrlAdvisoryFindings(axe);
  if (findings.length === 0) return "none";
  return findings
    .map((f) => `${f.impact}:${escapeTableCell(f.id)}${f.count > 1 ? `(${f.count})` : ""}`)
    .join(", ");
}

/**
 * Collect diff-hygiene advisories (>400 changed lines/file, >30 files, and explicit advisories).
 * Shared between summary rendering and `::warning::` annotation formatting.
 * @param {object} dh
 * @returns {string[]}
 */
function collectDiffHygieneAdvisories(dh) {
  if (!dh || typeof dh !== "object") return [];
  const parsedHunk = toFiniteNumber(dh.hunkLineThreshold);
  const hunkThreshold =
    parsedHunk !== null && parsedHunk > 0 ? parsedHunk : DEFAULT_HUNK_LINE_THRESHOLD;
  const parsedFileThreshold = toFiniteNumber(dh.fileCountThreshold);
  const fileThreshold =
    parsedFileThreshold !== null && parsedFileThreshold > 0
      ? parsedFileThreshold
      : DEFAULT_FILE_COUNT_THRESHOLD;

  const out = [];
  if (dh.perFileChangedLines && typeof dh.perFileChangedLines === "object") {
    const entries =
      dh.perFileChangedLines instanceof Map
        ? dh.perFileChangedLines.entries()
        : Array.isArray(dh.perFileChangedLines)
          ? []
          : Object.entries(dh.perFileChangedLines);
    for (const [file, rawLines] of entries) {
      const lines = toFiniteNumber(rawLines);
      if (lines !== null && lines > hunkThreshold) {
        out.push(
          `large change in ${file} (${lines} changed lines exceeds ${hunkThreshold}-line threshold)`
        );
      }
    }
  }
  const parsedFileCount = toFiniteNumber(dh.changedFileCount);
  const fileCount =
    parsedFileCount !== null
      ? parsedFileCount
      : Array.isArray(dh.changedFiles)
        ? dh.changedFiles.length
        : 0;
  if (fileCount > fileThreshold) {
    out.push(`${fileCount} files touched (exceeds ${fileThreshold}-file threshold)`);
  }
  for (const list of [dh.advisories, dh.advisory]) {
    if (!Array.isArray(list)) continue;
    for (const msg of list) {
      if (msg != null && String(msg).trim() !== "") out.push(String(msg));
    }
  }
  return out;
}

/**
 * Determine whether §7 manual verification requires a pending/blocking warning annotation.
 * @param {object} input
 * @param {"ui" | "no-ui" | "undeclared" | "diff-hygiene"} mode
 * @returns {{ pending: boolean, status: string, code: string, reason: string }}
 */
function resolveManualVerificationState(input, mode) {
  const comp = input.completeness && typeof input.completeness === "object"
    ? input.completeness
    : {};
  const mv = comp.manualVerification && typeof comp.manualVerification === "object"
    ? comp.manualVerification
    : null;

  if (!mv) {
    if (mode === "ui") {
      return {
        pending: true,
        status: "pending",
        code: "UNVERIFIABLE_APPROVER",
        reason: "§7 manual verification required; automated checks alone are not complete verification",
      };
    }
    return { pending: false, status: "na", code: "", reason: "" };
  }

  const rawStatus =
    typeof mv.status === "string"
      ? mv.status.trim()
      : mv.status != null
        ? String(mv.status).trim()
        : "";
  const displayStatus = rawStatus || "pending";
  const status = displayStatus.toLowerCase();
  const code = mv.code ? String(mv.code).trim() : "";
  const reason = mv.reason ? String(mv.reason).trim() : "";
  const upperCode = code.toUpperCase();
  const pending =
    PENDING_MANUAL_STATES.has(status) ||
    upperCode === "UNVERIFIABLE_APPROVER" ||
    upperCode === "UNVERIFIED" ||
    (!RESOLVED_MANUAL_STATES.has(status) && mode === "ui");

  return { pending, status: displayStatus, code, reason };
}

/**
 * Render section 1: Verdict and completeness.
 * @param {object} input
 * @param {"ui" | "no-ui" | "undeclared" | "diff-hygiene"} mode
 * @returns {string}
 */
function renderVerdictSection(input, mode) {
  const verdict = input.passed === true && mode !== "undeclared" ? "PASS" : "FAIL";
  const lines = [`## 1. ${SUMMARY_SECTIONS[0]}`, ""];
  lines.push(`- Verdict: **${verdict}**`);
  lines.push(`- Mode: \`${mode}\``);

  if (input.pr && typeof input.pr === "object") {
    const pr = input.pr;
    if (pr.repository || pr.number != null) {
      const repoPart = pr.repository ? escapeMarkdownText(pr.repository) : "";
      const prNum = toFiniteNumber(pr.number);
      const numPart = prNum !== null && prNum > 0 ? `#${prNum}` : "";
      if (repoPart || numPart) lines.push(`- PR: ${repoPart}${numPart}`);
    }
    if (pr.title) lines.push(`- PR title: ${escapeMarkdownText(pr.title)}`);
    const branch = pr.headRef || pr.branch;
    if (branch) lines.push(`- PR branch: ${escapeMarkdownText(branch)}`);
  }

  if (mode === "no-ui") {
    if (input.rationale) lines.push(`- Rationale: ${escapeMarkdownText(input.rationale)}`);
    const drift = Array.isArray(input.driftFiles) ? input.driftFiles : [];
    if (drift.length > 0) {
      lines.push(
        `- Drift warning (web-serving files touched): ${drift.map(escapeMarkdownText).join(", ")}`
      );
    }
  } else if (mode === "undeclared") {
    lines.push("- Classification: undeclared (fail closed; missing or invalid `.a11y.yml`)");
  } else if (mode === "diff-hygiene") {
    const dh = input.diffHygiene && typeof input.diffHygiene === "object" ? input.diffHygiene : {};
    const blocking = Array.isArray(dh.blocking) ? dh.blocking : [];
    const advisories = collectDiffHygieneAdvisories(dh);
    const lint = dh.lint && typeof dh.lint === "object" ? dh.lint : null;

    if (lint && lint.ran === true) {
      const lintStatus = lint.passed === true ? "passed" : "failed";
      const toolLabel = lint.tool ? ` (${escapeMarkdownText(lint.tool)})` : "";
      lines.push(`- Lint/format check${toolLabel}: ${lintStatus}`);
    } else {
      lines.push("- Lint/format check: not run by diff-hygiene (delegated to repo CI)");
    }
    if (blocking.length > 0) {
      lines.push("- Blocking findings:");
      for (const b of blocking) lines.push(`  - ${escapeMarkdownText(b)}`);
    }
    if (advisories.length > 0) {
      lines.push("- Advisory notes (non-blocking):");
      for (const a of advisories) lines.push(`  - ${escapeMarkdownText(a)}`);
    }
  }

  const comp = input.completeness && typeof input.completeness === "object"
    ? input.completeness
    : {};
  if (typeof comp.automatedComplete === "boolean") {
    lines.push(`- Automated checks complete: ${comp.automatedComplete ? "yes" : "no"}`);
  }
  const hasExplicitMv = comp.manualVerification && typeof comp.manualVerification === "object";
  if (hasExplicitMv || mode === "ui") {
    const mv = resolveManualVerificationState(input, mode);
    const parts = [escapeMarkdownText(mv.status)];
    if (mv.code) parts.push(escapeMarkdownText(mv.code));
    if (mv.reason) parts.push(escapeMarkdownText(mv.reason));
    lines.push(`- §7 Manual verification: ${parts.join(" — ")}`);
  }
  return lines.join("\n");
}

/**
 * Render section 2: Per-URL axe and Lighthouse results.
 * @param {object} input
 * @param {"ui" | "no-ui" | "undeclared" | "diff-hygiene"} mode
 * @returns {string}
 */
function renderPerUrlSection(input, mode) {
  const lines = [`## 2. ${SUMMARY_SECTIONS[1]}`, ""];
  if (mode !== "ui") {
    lines.push(inapplicableMarker(mode, "no URLs scanned"));
    return lines.join("\n");
  }
  const results = Array.isArray(input.urlResults)
    ? input.urlResults.filter((row) => row && typeof row === "object" && !Array.isArray(row))
    : [];
  if (results.length === 0) {
    lines.push("No per-URL scan results captured (see Stage errors).");
    return lines.join("\n");
  }

  lines.push(
    "| URL | HTTP / Readiness | Axe (crit/ser/mod/min) | Moderate & Minor Rules | Lighthouse (min 0.95) | Status |"
  );
  lines.push("|---|---|---|---|---|---|");

  for (const row of results) {
    const url = escapeTableCell(row.canonicalUrl || row.url || "(unknown)");
    const http = row.httpStatus != null ? escapeTableCell(row.httpStatus) : "-";
    const ready = row.readiness ? escapeTableCell(row.readiness) : "-";
    const axe = row.axe && typeof row.axe === "object" ? row.axe : {};
    const axeError = axe.toolError || axe.error || axe.runtimeError;
    let axeCell;
    if (axeError) {
      const errText =
        typeof axeError === "object" && axeError !== null && "message" in axeError
          ? axeError.message
          : axeError;
      axeCell = `ERROR (${escapeTableCell(errText)})`;
    } else {
      const crit = toFiniteNumber(axe.critical) ?? 0;
      const ser = toFiniteNumber(axe.serious) ?? 0;
      const mod = toFiniteNumber(axe.moderate) ?? 0;
      const min = toFiniteNumber(axe.minor) ?? 0;
      const waivedCount = toFiniteNumber(axe.waivedCount);
      const waivedNote = waivedCount !== null && waivedCount > 0 ? ` (waived ${waivedCount})` : "";
      axeCell = `${crit}/${ser}/${mod}/${min}${waivedNote}`;
    }
    const advisoryCell = formatAdvisoryRules(axe);

    const lh = row.lighthouse && typeof row.lighthouse === "object" ? row.lighthouse : {};
    let lhCell = "missing";
    if (lh.runtimeError) {
      lhCell = `runtimeError: ${escapeTableCell(lh.runtimeError)}`;
    } else {
      const score = toFiniteNumber(lh.score);
      if (score !== null) {
        const parsedMin = toFiniteNumber(lh.minScore);
        const minThreshold = parsedMin !== null && parsedMin > 0 ? parsedMin : LIGHTHOUSE_MIN_SCORE;
        lhCell = `${score} (min ${minThreshold})`;
      }
    }

    const rowPass = row.passed === true ? "PASS" : "FAIL";
    lines.push(`| ${url} | ${http} / ${ready} | ${axeCell} | ${advisoryCell} | ${lhCell} | ${rowPass} |`);
  }
  return lines.join("\n");
}

/**
 * Collect and normalize stage error entries before deciding whether any errors exist.
 * @param {object} input
 * @param {"ui" | "no-ui" | "undeclared" | "diff-hygiene"} mode
 * @returns {string[]}
 */
function normalizeStageErrors(input, mode) {
  const rawErrs = Array.isArray(input.stageErrors) ? [...input.stageErrors] : [];
  if (mode === "undeclared" && input.classificationError) {
    rawErrs.unshift({ stage: "classify", message: String(input.classificationError) });
  }
  if (mode === "diff-hygiene" && input.diffHygiene && Array.isArray(input.diffHygiene.stageErrors)) {
    for (const msg of input.diffHygiene.stageErrors) {
      if (msg != null && String(msg).trim() !== "") {
        rawErrs.push({ stage: "diff-hygiene", message: String(msg) });
      }
    }
  }
  const normalized = [];
  for (const err of rawErrs) {
    if (typeof err === "string") {
      if (err.trim() !== "") normalized.push(escapeMarkdownText(err));
    } else if (err && typeof err === "object" && !Array.isArray(err)) {
      const prefix = err.stage ? `[${escapeMarkdownText(err.stage)}] ` : "";
      normalized.push(`${prefix}${escapeMarkdownText(err.message || "Unknown stage error")}`);
    }
  }
  return normalized;
}

/**
 * Render section 3: Stage errors.
 * @param {object} input
 * @param {"ui" | "no-ui" | "undeclared" | "diff-hygiene"} mode
 * @returns {string}
 */
function renderStageErrorsSection(input, mode) {
  const lines = [`## 3. ${SUMMARY_SECTIONS[2]}`, ""];
  const errs = normalizeStageErrors(input, mode);
  if (errs.length === 0) {
    if (mode !== "ui") {
      lines.push(inapplicableMarker(mode, "no capture/evaluate stage errors"));
    } else {
      lines.push("None.");
    }
    return lines.join("\n");
  }
  for (const err of errs) {
    lines.push(`- ${err}`);
  }
  return lines.join("\n");
}

/**
 * Render section 4: Active exemptions.
 * @param {object} input
 * @param {"ui" | "no-ui" | "undeclared" | "diff-hygiene"} mode
 * @returns {string}
 */
function renderExemptionsSection(input, mode) {
  const lines = [`## 4. ${SUMMARY_SECTIONS[3]}`, ""];
  if (mode !== "ui") {
    lines.push(inapplicableMarker(mode, "exemptions do not apply"));
    return lines.join("\n");
  }
  const ex = input.exemptions && typeof input.exemptions === "object" ? input.exemptions : {};
  const active = Array.isArray(ex.active)
    ? ex.active.filter((item) => item && typeof item === "object" && !Array.isArray(item))
    : [];
  const errors = Array.isArray(ex.errors) ? ex.errors : [];

  if (errors.length > 0) {
    for (const err of errors) lines.push(`- Validation error: ${escapeMarkdownText(err)}`);
  }
  if (active.length === 0) {
    if (errors.length === 0) lines.push("None.");
    return lines.join("\n");
  }
  lines.push("| Repository | URL / Scope | Rule ID | Approver | Expires | Applied | Reason |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const item of active) {
    if (!item || typeof item !== "object") continue;
    const applied = toFiniteNumber(item.appliedCount) ?? 0;
    lines.push(
      `| ${escapeTableCell(item.repository || "-")} | ${escapeTableCell(item.url || item.scope || "-")} | ${escapeTableCell(item.ruleId || "-")} | ${escapeTableCell(item.approver || "-")} | ${escapeTableCell(item.expires || "-")} | ${applied} | ${escapeTableCell(item.reason || "-")} |`
    );
  }
  return lines.join("\n");
}

/**
 * Render section 5: Artifact reference.
 * @param {object} input
 * @param {"ui" | "no-ui" | "undeclared" | "diff-hygiene"} mode
 * @returns {string}
 */
function renderArtifactSection(input, mode) {
  const lines = [`## 5. ${SUMMARY_SECTIONS[4]}`, ""];
  const art = input.artifact && typeof input.artifact === "object" ? input.artifact : null;
  if (!art || (!art.artifactId && !art.artifactName && !art.manifestSha256)) {
    if (mode !== "ui") {
      lines.push(inapplicableMarker(mode, "no scan artifact produced"));
    } else {
      lines.push("Unavailable — no scan artifact reference recorded.");
    }
    return lines.join("\n");
  }
  if (art.artifactId) lines.push(`- Artifact ID: ${escapeMarkdownText(art.artifactId)}`);
  if (art.artifactName) lines.push(`- Artifact name: ${escapeMarkdownText(art.artifactName)}`);
  if (art.manifestSha256) lines.push(`- Manifest SHA-256: ${escapeMarkdownText(art.manifestSha256)}`);
  if (art.runId) lines.push(`- Run ID: ${escapeMarkdownText(art.runId)}`);
  if (art.runAttempt) lines.push(`- Run attempt: ${escapeMarkdownText(art.runAttempt)}`);
  return lines.join("\n");
}

/**
 * Render the complete `$GITHUB_STEP_SUMMARY` Markdown string in strict `A11Y-1.10` order.
 * @param {object} input
 * @returns {string}
 */
export function renderSummary(input = {}) {
  const safeInput = input && typeof input === "object" ? input : {};
  const mode = normalizeMode(safeInput.mode);
  const sections = [
    renderVerdictSection(safeInput, mode),
    renderPerUrlSection(safeInput, mode),
    renderStageErrorsSection(safeInput, mode),
    renderExemptionsSection(safeInput, mode),
    renderArtifactSection(safeInput, mode),
  ];
  return sections.join("\n\n") + "\n";
}

/**
 * Format structured `::warning::` annotations for moderate/minor axe findings (by rule ID
 * and URL), pending §7 manual verification / `UNVERIFIABLE_APPROVER`, no-UI drift, and
 * diff-hygiene advisories (`> 400` lines/file or `> 30` files) (`A11Y-1.9`, `A11Y-1.10`).
 * @param {object} input
 * @returns {string[]}
 */
export function formatAnnotations(input = {}) {
  const safeInput = input && typeof input === "object" ? input : {};
  const mode = normalizeMode(safeInput.mode);
  const annotations = [];

  if (mode === "ui") {
    const results = Array.isArray(safeInput.urlResults) ? safeInput.urlResults : [];
    for (const row of results) {
      if (!row || typeof row !== "object") continue;
      const targetUrl = String(row.canonicalUrl || row.url || "(unknown)");
      const findings = collectUrlAdvisoryFindings(row.axe);
      for (const finding of findings) {
        annotations.push(
          formatWarningAnnotation(
            `[a11y][axe:${finding.impact}] rule=${finding.id} url=${targetUrl} count=${finding.count}`
          )
        );
      }
    }
  }

  const mv = resolveManualVerificationState(safeInput, mode);
  if (mv.pending) {
    const details = [
      `status=${mv.status}`,
      mv.code ? `code=${mv.code}` : "",
      mv.reason || "",
    ]
      .filter(Boolean)
      .join(" ");
    annotations.push(
      formatWarningAnnotation(`[a11y][manual-verification] §7 manual verification pending: ${details}`)
    );
  }

  if (mode === "no-ui" && Array.isArray(safeInput.driftFiles) && safeInput.driftFiles.length > 0) {
    annotations.push(
      formatWarningAnnotation(
        `[a11y][no-ui-drift] Web-serving file(s) touched in ui:false PR: ${safeInput.driftFiles.join(", ")}`
      )
    );
  }

  if (safeInput.diffHygiene && typeof safeInput.diffHygiene === "object") {
    for (const advisory of collectDiffHygieneAdvisories(safeInput.diffHygiene)) {
      annotations.push(formatWarningAnnotation(`[diff-hygiene][advisory] ${advisory}`));
    }
  }

  return annotations;
}
