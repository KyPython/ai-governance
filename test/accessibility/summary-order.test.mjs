import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SUMMARY_SECTIONS,
  escapeAnnotationValue,
  escapeMarkdownText,
  escapeTableCell,
  formatAnnotations,
  formatWarningAnnotation,
  renderSummary,
} from "../../scripts/accessibility/summary.js";

/**
 * Helper verifying that all 5 A11Y-1.10 headings appear once in exact order.
 * @param {string} markdown
 */
function assertFixedSectionOrder(markdown) {
  const expectedHeadings = [
    "## 1. Verdict and completeness",
    "## 2. Per-URL axe and Lighthouse results",
    "## 3. Stage errors",
    "## 4. Active exemptions",
    "## 5. Artifact reference",
  ];
  assert.deepEqual(SUMMARY_SECTIONS, [
    "Verdict and completeness",
    "Per-URL axe and Lighthouse results",
    "Stage errors",
    "Active exemptions",
    "Artifact reference",
  ]);
  let cursor = -1;
  for (const heading of expectedHeadings) {
    const first = markdown.indexOf(heading);
    assert.notEqual(first, -1, `Missing required heading: ${heading}`);
    assert.equal(
      markdown.indexOf(heading, first + 1),
      -1,
      `Duplicate required heading: ${heading}`
    );
    assert.ok(first > cursor, `Heading out of order: ${heading}`);
    cursor = first;
  }
}

/**
 * Extract the body text of a single numbered section up to the next `## ` heading.
 * @param {string} markdown
 * @param {number} index 1-based section index
 * @returns {string}
 */
function sectionBody(markdown, index) {
  const startHeading = `## ${index}. ${SUMMARY_SECTIONS[index - 1]}`;
  const start = markdown.indexOf(startHeading);
  assert.notEqual(start, -1, `Missing heading ${startHeading}`);
  const afterStart = start + startHeading.length;
  const next = markdown.indexOf("\n## ", afterStart);
  return (next === -1 ? markdown.slice(afterStart) : markdown.slice(afterStart, next)).trim();
}

describe("A11Y-1.10: fixed summary section ordering and ui:true rendering", () => {
  it("A11Y-1.10 emits all five sections in strict fixed order for ui:true runs", () => {
    const markdown = renderSummary({
      mode: "ui:true",
      passed: false,
      completeness: {
        automatedComplete: true,
        manualVerification: {
          status: "pending",
          code: "UNVERIFIABLE_APPROVER",
          reason: "Owner key enrollment pending Spec ID: OSA B1 closure",
        },
      },
      urlResults: [
        {
          url: "http://127.0.0.1:41234/",
          canonicalUrl: "http://localhost:3000/",
          httpStatus: 200,
          readiness: "ready",
          passed: true,
          axe: {
            critical: 0,
            serious: 0,
            moderate: 1,
            minor: 1,
            moderateFindings: [{ id: "heading-order", count: 1 }],
            minorFindings: [{ id: "region", count: 2 }],
          },
          lighthouse: { score: 0.98, passed: true },
        },
        {
          url: "http://127.0.0.1:41234/checkout",
          canonicalUrl: "http://localhost:3000/checkout",
          httpStatus: 200,
          readiness: "ready",
          passed: false,
          axe: {
            critical: 0,
            serious: 1,
            moderate: 0,
            minor: 0,
            waivedCount: 1,
            rawBlockingCount: 1,
          },
          lighthouse: { score: 0.91, passed: false },
        },
      ],
      stageErrors: [
        { stage: "evaluate", message: "Lighthouse score 0.91 below 0.95 on /checkout" },
      ],
      exemptions: {
        active: [
          {
            repository: "KyPython/visit-taniti",
            url: "http://localhost:3000/checkout",
            ruleId: "color-contrast",
            reason: "Legacy widget pending Q1 redesign",
            approver: "KyPython",
            created: "2026-12-01",
            expires: "2027-01-15T00:00:00Z",
            appliedCount: 1,
          },
        ],
      },
      artifact: {
        artifactId: "987654321",
        artifactName: "a11y-evidence-101-1",
        manifestSha256: "a".repeat(64),
        runId: "101",
        runAttempt: "1",
      },
    });

    assertFixedSectionOrder(markdown);
    // A11Y-2.2 / A11Y-2.3 / A11Y-4.4: moderate/minor rule IDs + URLs and measured Lighthouse score even when waived
    assert.match(markdown, /Verdict:\s*\*\*FAIL\*\*/i);
    assert.match(markdown, /UNVERIFIABLE_APPROVER/);
    assert.match(markdown, /heading-order/);
    assert.match(markdown, /region/);
    assert.match(markdown, /0\.98/);
    assert.match(markdown, /0\.91/);
    assert.match(markdown, /Lighthouse score 0\.91 below 0\.95 on \/checkout/);
    assert.match(markdown, /color-contrast/);
    assert.match(markdown, /987654321/);
    assert.match(markdown, /a11y-evidence-101-1/);
  });

  it("A11Y-1.10 (A11Y-1.3) keeps all five headings and marks unused sections inapplicable for ui:false runs", () => {
    const markdown = renderSummary({
      mode: "ui:false",
      passed: true,
      rationale: "CLI-only governance repository with no served web UI.",
      driftFiles: ["web/index.html"],
    });

    assertFixedSectionOrder(markdown);
    const s1 = sectionBody(markdown, 1);
    const s2 = sectionBody(markdown, 2);
    const s3 = sectionBody(markdown, 3);
    const s4 = sectionBody(markdown, 4);
    const s5 = sectionBody(markdown, 5);

    assert.match(s1, /Verdict:\s*\*\*PASS\*\*/);
    assert.match(s1, /no-ui|ui:false/i);
    assert.match(s1, /CLI-only governance repository/);
    assert.match(s1, /web\/index\.html/);
    assert.match(s2, /Not applicable/i);
    assert.match(s3, /Not applicable/i);
    assert.match(s4, /Not applicable/i);
    assert.match(s5, /Not applicable/i);
  });

  it("A11Y-1.10 (A11Y-1.4) distinguishes undeclared fail-closed runs and marks unused sections inapplicable", () => {
    const markdown = renderSummary({
      mode: "undeclared",
      passed: true, // even if caller omits/passes true, undeclared MUST fail closed
      classificationError: "Missing .a11y.yml at PR head",
    });

    assertFixedSectionOrder(markdown);
    const s1 = sectionBody(markdown, 1);
    const s2 = sectionBody(markdown, 2);
    const s3 = sectionBody(markdown, 3);
    const s4 = sectionBody(markdown, 4);
    const s5 = sectionBody(markdown, 5);

    assert.match(s1, /Verdict:\s*\*\*FAIL\*\*/);
    assert.match(s1, /undeclared/i);
    assert.doesNotMatch(s1, /\bexempt\b/i);
    assert.match(s2, /Not applicable/i);
    assert.match(s3, /Missing \.a11y\.yml at PR head/);
    assert.match(s4, /Not applicable/i);
    assert.match(s5, /Not applicable/i);
  });

  it("A11Y-1.10 (A11Y-9.3, A11Y-9.5) keeps all five headings and marks unused sections inapplicable for diff-hygiene runs without hardcoded lintPassed", () => {
    const markdown = renderSummary({
      mode: "diff-hygiene",
      passed: false,
      diffHygiene: {
        blocking: ["files outside declared manifest: scripts/extra.js"],
        advisories: ["large change in scripts/summary.js (450 lines)"],
        lint: { ran: false },
      },
    });

    assertFixedSectionOrder(markdown);
    const s1 = sectionBody(markdown, 1);
    const s2 = sectionBody(markdown, 2);
    const s3 = sectionBody(markdown, 3);
    const s4 = sectionBody(markdown, 4);
    const s5 = sectionBody(markdown, 5);

    assert.match(s1, /Verdict:\s*\*\*FAIL\*\*/);
    assert.match(s1, /diff-hygiene/);
    assert.match(s1, /scripts\/extra\.js/);
    assert.match(s1, /450 lines/);
    assert.match(s1, /lint.*not run|delegated to repo CI/i);
    assert.doesNotMatch(s1, /lint:\s*passed/i);
    assert.match(s2, /Not applicable/i);
    assert.match(s3, /Not applicable/i);
    assert.match(s4, /Not applicable/i);
    assert.match(s5, /Not applicable/i);
  });
});

describe("A11Y-1.9: untrusted PR text and summary table escaping", () => {
  it("A11Y-1.9 escapes HTML, Markdown table pipes, backticks, newlines, and workflow commands in cells and PR metadata", () => {
    const raw =
      "feat: inject | col <script>alert(1)</script> `whoami`\r\n::error::fake-err\n::warning::fake-warn";
    const escapedCell = escapeTableCell(raw);
    const escapedText = escapeMarkdownText(raw);

    for (const out of [escapedCell, escapedText]) {
      assert.ok(!out.includes("<"), "raw < must be escaped");
      assert.ok(!out.includes(">"), "raw > must be escaped");
      assert.ok(!out.includes("|"), "raw | must be escaped");
      assert.ok(!out.includes("`"), "raw backtick must be escaped");
      assert.ok(!out.includes("\n"), "raw newline must be removed/escaped");
      assert.ok(!out.includes("\r"), "raw CR must be removed/escaped");
      assert.ok(!out.includes("::error::"), "::error:: must be stripped/escaped");
      assert.ok(!out.includes("::warning::"), "::warning:: must be stripped/escaped");
      assert.match(out, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    }
  });

  it("A11Y-1.9 escapes untrusted PR title, PR body, branch name, table cells, errors, and exemptions inside renderSummary", () => {
    const markdown = renderSummary({
      mode: "ui:true",
      passed: false,
      pr: {
        title: "fix: <img src=x onerror=alert(1)> | `sh`\n::error::title-inject",
        body: "Body\n::warning::body-inject\n<script>evil()</script>",
        headRef: "feat/x|y`z<tag>\r\n::error::branch-inject",
        repository: "KyPython/visit-taniti",
        number: 42,
      },
      urlResults: [
        {
          url: "http://127.0.0.1:41234/?q=<script>|`a`\n::error::url-inject",
          httpStatus: 200,
          readiness: "ready",
          passed: false,
          axe: {
            critical: 0,
            serious: 0,
            moderate: 1,
            minor: 0,
            moderateFindings: [{ id: "rule|<x>`y`\n::warning::rule-inject", count: 1 }],
          },
          lighthouse: {
            runtimeError: "ERR|<boom>`x`\n::error::lh-inject",
          },
        },
      ],
      stageErrors: ["stage boom | <script> `x`\r\n::error::err-inject"],
      exemptions: {
        active: [
          {
            repository: "KyPython/visit-taniti",
            url: "http://localhost:3000/|bad",
            ruleId: "rule`<id>",
            reason: "reason | <img src=x>\n::warning::ex-inject",
            approver: "user|`x`<y>",
            created: "2026-12-01",
            expires: "2027-01-01",
            appliedCount: 1,
          },
        ],
      },
      artifact: {
        artifactId: "123|<script>",
        artifactName: "art`name\n::error::art-inject",
        manifestSha256: "deadbeef|bad",
      },
    });

    assertFixedSectionOrder(markdown);
    assert.ok(!markdown.includes("<script>"));
    assert.ok(!markdown.includes("<img"));
    assert.ok(!markdown.includes("<boom>"));
    assert.ok(!markdown.includes("<tag>"));
    assert.ok(!markdown.includes("::error::"));
    assert.ok(!markdown.includes("::warning::"));

    // Verify table rows retain exact column count (6 data columns -> 7 pipe delimiters per row)
    const s2 = sectionBody(markdown, 2);
    const urlTableRows = s2.split("\n").filter((l) => l.startsWith("|"));
    assert.equal(urlTableRows.length, 3, "header + separator + 1 URL row (no broken newlines)");
    for (const row of urlTableRows) {
      assert.equal(row.split("|").length - 1, 7, `Unexpected pipe count in row: ${row}`);
    }

    const s4 = sectionBody(markdown, 4);
    const exTableRows = s4.split("\n").filter((l) => l.startsWith("|"));
    assert.equal(exTableRows.length, 3, "header + separator + 1 exemption row");
    for (const row of exTableRows) {
      assert.equal(row.split("|").length - 1, 8, `Unexpected pipe count in exemption row: ${row}`);
    }
  });
});

describe("A11Y-1.9, A11Y-1.10: workflow command escaping and structured ::warning:: annotations", () => {
  it("A11Y-1.9 escapes %, CR, LF to %25, %0D, %0A and strips/neutralizes workflow commands in ::warning:: lines", () => {
    const raw = "100% fail\r\n::error::injected\n::warning title=evil::bad\n%0A::notice::fake";
    const escaped = escapeAnnotationValue(raw);
    const line = formatWarningAnnotation(raw);

    assert.ok(line.startsWith("::warning::"));
    assert.ok(!line.includes("\n"));
    assert.ok(!line.includes("\r"));
    assert.ok(escaped.includes("100%25 fail%0D%0A"));
    assert.ok(escaped.includes("%250A"));
    assert.ok(!escaped.includes("::error::"));
    assert.ok(!escaped.includes("::warning"));
    assert.ok(!escaped.includes("::notice::"));
    // Only the outer ::warning:: prefix exists on the line
    assert.equal(line.indexOf("::warning::", 1), -1);
  });

  it("A11Y-1.9 strips OSC/CSI ANSI escapes and neutralizes colon-bearing workflow parameters and backslash-pipes", () => {
    const ansiPayload = "\x1b[31mred\x1b[0m \x1b]8;;https://evil.example\x07click\x1b]8;;\x07";
    assert.equal(escapeMarkdownText(ansiPayload), "red click");
    assert.equal(escapeAnnotationValue(ansiPayload), "red click");

    const cmdPayload =
      "::warning title=http://evil::bad\n::::error::::x\n::add-mask::secret\n::set-env name=X::Y";
    const escapedAnn = escapeAnnotationValue(cmdPayload);
    assert.ok(!escapedAnn.includes("::"));
    assert.ok(!escapedAnn.includes("\n"));

    const pipePayload = "left\\\\|right [link](https://evil.example)";
    const escapedCell = escapeTableCell(pipePayload);
    assert.ok(!escapedCell.includes("|"));
    assert.ok(!escapedCell.includes("["));
    assert.ok(!escapedCell.includes("]"));
  });

  it("A11Y-1.10 (A11Y-2.2, A11Y-7.2, A11Y-7.5) emits ::warning:: annotations for moderate/minor axe findings by rule ID and URL and pending §7 UNVERIFIABLE_APPROVER state", () => {
    const annotations = formatAnnotations({
      mode: "ui:true",
      passed: true,
      completeness: {
        automatedComplete: true,
        manualVerification: {
          status: "pending",
          code: "UNVERIFIABLE_APPROVER",
          reason: "Awaiting Spec ID: OSA owner key enrollment",
        },
      },
      urlResults: [
        {
          url: "http://127.0.0.1:41234/about",
          canonicalUrl: "http://localhost:3000/about",
          passed: true,
          axe: {
            critical: 0,
            serious: 0,
            moderate: 2,
            minor: 1,
            moderateFindings: [{ id: "heading-order", count: 2 }],
            minorFindings: [{ id: "region", count: 1 }],
          },
          lighthouse: { score: 0.99, passed: true },
        },
      ],
    });

    assert.equal(annotations.length, 3);
    for (const line of annotations) {
      assert.ok(line.startsWith("::warning::"), `Expected ::warning:: prefix: ${line}`);
      assert.ok(!line.includes("\n"));
      assert.ok(!line.includes("\r"));
    }
    assert.ok(
      annotations.some((l) => l.includes("heading-order") && l.includes("http://localhost:3000/about") && l.includes("moderate"))
    );
    assert.ok(
      annotations.some((l) => l.includes("region") && l.includes("http://localhost:3000/about") && l.includes("minor"))
    );
    assert.ok(
      annotations.some((l) => l.includes("UNVERIFIABLE_APPROVER") && l.includes("manual"))
    );
  });

  it("A11Y-1.10 (A11Y-9.4, A11Y-9.5, A11Y-1.9) emits ::warning:: annotations for diff-hygiene >400 lines and >30 files while neutralizing malicious filenames", () => {
    const manyFiles = Array.from({ length: 31 }, (_, i) => `src/file-${i}.js`);
    const perFileChangedLines = JSON.parse(
      '{"src/big\\n::error::evil.js": 401, "src/exact.js": 400, "__proto__": 450}'
    );

    const annotations = formatAnnotations({
      mode: "diff-hygiene",
      passed: true,
      diffHygiene: {
        changedFiles: manyFiles,
        perFileChangedLines,
      },
    });

    assert.equal(annotations.length, 3);
    for (const line of annotations) {
      assert.ok(line.startsWith("::warning::"));
      assert.ok(!line.includes("\n"));
      assert.ok(!line.includes("::error::"));
    }
    assert.ok(annotations.some((l) => l.includes("401") && l.includes("src/big%0A")));
    assert.ok(!annotations.some((l) => l.includes("src/exact.js")), "400 lines is not > 400");
    assert.ok(annotations.some((l) => l.includes("31") && l.includes("30")));
    assert.ok(annotations.some((l) => l.includes("__proto__") && l.includes("450")));
  });

  it("A11Y-1.10 (A11Y-9.4, A11Y-9.5) handles Map perFileChangedLines, ignores null thresholds, and surfaces singular diffHygiene advisory and stageErrors", () => {
    const manyFiles = Array.from({ length: 31 }, (_, i) => `src/f-${i}.js`);
    const perFileMap = new Map([
      ["src/big-map.js", 401],
      ["src/small-map.js", 400],
    ]);
    const input = {
      mode: "diff-hygiene",
      passed: false,
      diffHygiene: {
        hunkLineThreshold: null,
        fileCountThreshold: null,
        changedFileCount: null,
        changedFiles: manyFiles,
        perFileChangedLines: perFileMap,
        advisory: ["custom advisory note"],
        stageErrors: ["git merge-base failed"],
      },
    };

    const markdown = renderSummary(input);
    assertFixedSectionOrder(markdown);
    const s1 = sectionBody(markdown, 1);
    const s3 = sectionBody(markdown, 3);
    assert.match(s1, /src\/big-map\.js/);
    assert.doesNotMatch(s1, /src\/small-map\.js/);
    assert.match(s1, /31 files touched/);
    assert.match(s1, /custom advisory note/);
    assert.match(s3, /git merge-base failed/);
    assert.doesNotMatch(s3, /Not applicable/i);

    const annotations = formatAnnotations(input);
    assert.equal(annotations.length, 3);
    assert.ok(annotations.some((l) => l.includes("src/big-map.js") && l.includes("401")));
    assert.ok(annotations.some((l) => l.includes("31 files touched")));
    assert.ok(annotations.some((l) => l.includes("custom advisory note")));
  });

  it("A11Y-1.10 (A11Y-2.2, A11Y-2.3, A11Y-7.2, A11Y-7.5) counts raw axe nodes, guards non-numeric scores/counts, and defaults ui:true manual verification to pending", () => {
    const uiInput = {
      mode: "ui:true",
      passed: false,
      pr: { repository: "KyPython/visit-taniti", number: "" },
      urlResults: [
        {
          url: "http://127.0.0.1:41234/form",
          canonicalUrl: "http://localhost:3000/form",
          passed: false,
          axe: {
            critical: "bad",
            serious: 0,
            moderate: 1,
            minor: 0,
            violations: [{ id: "table-fake-caption", impact: "moderate", nodes: [{}, {}] }],
          },
          lighthouse: { score: "", minScore: null },
        },
      ],
      exemptions: {
        active: [
          {
            repository: "KyPython/visit-taniti",
            url: "http://localhost:3000/form",
            ruleId: "color-contrast",
            appliedCount: "bad",
          },
        ],
      },
    };

    const markdown = renderSummary(uiInput);
    assertFixedSectionOrder(markdown);
    const s1 = sectionBody(markdown, 1);
    const s2 = sectionBody(markdown, 2);
    const s4 = sectionBody(markdown, 4);

    assert.doesNotMatch(markdown, /\bNaN\b/);
    assert.doesNotMatch(s1, /#0\b/);
    assert.match(s1, /§7 Manual verification:.*pending.*UNVERIFIABLE_APPROVER/);
    assert.match(s2, /moderate:table-fake-caption\(2\)/);
    assert.match(s2, /\|\s*missing\s*\|/);
    assert.doesNotMatch(s4, /\bNaN\b/);

    const defaultPendingAnnotations = formatAnnotations(uiInput);
    assert.equal(defaultPendingAnnotations.length, 2);
    assert.ok(
      defaultPendingAnnotations.some(
        (l) => l.includes("rule=table-fake-caption") && l.includes("count=2")
      )
    );
    assert.ok(
      defaultPendingAnnotations.some((l) => l.includes("UNVERIFIABLE_APPROVER"))
    );

    const unverifiedCodeAnnotations = formatAnnotations({
      mode: "ui:true",
      passed: true,
      completeness: { manualVerification: { status: "success", code: "UNVERIFIED" } },
      urlResults: [],
    });
    assert.equal(unverifiedCodeAnnotations.length, 1);
    assert.match(unverifiedCodeAnnotations[0], /UNVERIFIED/);

    const verifiedAnnotations = formatAnnotations({
      mode: "ui:true",
      passed: true,
      completeness: { manualVerification: { status: "success" } },
      urlResults: [],
    });
    assert.deepEqual(verifiedAnnotations, []);

    const cleanNoUiAnnotations = formatAnnotations({ mode: "ui:false", passed: true });
    assert.deepEqual(cleanNoUiAnnotations, []);
  });

  it("A11Y-1.10 (A11Y-10.1, A11Y-2.2, A11Y-7.2) renders axe tool errors distinctly, avoids double-counting advisory sources, trims whitespace-only manual status, and ignores null array entries", () => {
    const axeErrorSummary = renderSummary({
      mode: "ui:true",
      passed: false,
      completeness: {
        manualVerification: { status: "   " },
      },
      urlResults: [
        {
          url: "http://127.0.0.1:41234/err",
          canonicalUrl: "http://localhost:3000/err",
          httpStatus: 200,
          readiness: "ready",
          passed: false,
          axe: {
            toolError: "axe-core crashed | <err>\n::error::inject",
          },
          lighthouse: { score: 0.99, passed: true },
        },
        {
          url: "http://127.0.0.1:41234/err2",
          canonicalUrl: "http://localhost:3000/err2",
          httpStatus: 200,
          readiness: "ready",
          passed: false,
          axe: { error: "timeout waiting for axe" },
          lighthouse: { score: 0.99, passed: true },
        },
        {
          url: "http://127.0.0.1:41234/err3",
          canonicalUrl: "http://localhost:3000/err3",
          httpStatus: 200,
          readiness: "ready",
          passed: false,
          axe: { runtimeError: "browser disconnected" },
          lighthouse: { score: 0.99, passed: true },
        },
      ],
    });
    const errS1 = sectionBody(axeErrorSummary, 1);
    const errS2 = sectionBody(axeErrorSummary, 2);
    assert.match(errS1, /§7 Manual verification:\s*pending\b/);
    assert.doesNotMatch(errS1, /§7 Manual verification:\s{2,}/);
    assert.match(errS2, /ERROR \(axe-core crashed/);
    assert.match(errS2, /ERROR \(timeout waiting for axe\)/);
    assert.match(errS2, /ERROR \(browser disconnected\)/);
    assert.doesNotMatch(errS2, /0\/0\/0\/0/);
    assert.ok(!errS2.includes("::error::"));
    assert.ok(!errS2.includes("<err>"));

    const whitespaceAnnotations = formatAnnotations({
      mode: "ui:true",
      passed: true,
      completeness: { manualVerification: { status: "   " } },
      urlResults: [],
    });
    assert.equal(whitespaceAnnotations.length, 1);
    assert.match(whitespaceAnnotations[0], /status=pending\b/);

    const dedupInput = {
      mode: "ui:true",
      passed: true,
      completeness: { manualVerification: { status: "success" } },
      urlResults: [
        {
          url: "http://127.0.0.1:41234/dup",
          canonicalUrl: "http://localhost:3000/dup",
          passed: true,
          axe: {
            critical: 0,
            serious: 0,
            moderate: 1,
            minor: 0,
            moderateFindings: [{ id: "heading-order", count: 1 }],
            violations: [{ id: "heading-order", impact: "moderate", nodes: [{}] }],
          },
          lighthouse: { score: 0.99, passed: true },
        },
      ],
    };
    const dedupSummary = renderSummary(dedupInput);
    const dedupS2 = sectionBody(dedupSummary, 2);
    assert.match(dedupS2, /\|\s*moderate:heading-order\s*\|/);
    assert.doesNotMatch(dedupS2, /moderate:heading-order\(2\)/);

    const dedupAnnotations = formatAnnotations(dedupInput);
    assert.equal(dedupAnnotations.length, 1);
    assert.match(dedupAnnotations[0], /rule=heading-order .*count=1$/);

    const nullEntriesSummary = renderSummary({
      mode: "ui:true",
      passed: false,
      urlResults: [null, undefined],
      stageErrors: [null, undefined, "   "],
      exemptions: { active: [null] },
    });
    const nullS2 = sectionBody(nullEntriesSummary, 2);
    const nullS3 = sectionBody(nullEntriesSummary, 3);
    const nullS4 = sectionBody(nullEntriesSummary, 4);
    assert.match(nullS2, /No per-URL scan results captured/);
    assert.doesNotMatch(nullS2, /^\| URL \|/m);
    assert.equal(nullS3, "None.");
    assert.equal(nullS4, "None.");
  });
});
