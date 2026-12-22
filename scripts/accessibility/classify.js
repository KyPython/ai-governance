/**
 * Accessibility enforcement — strict YAML parser, `.a11y.yml` schema classifier,
 * OD-3 review-path router, and trusted `origin/<base_ref>` base reader.
 *
 * Pure ESM, zero external dependencies (Node 22 built-ins only).
 * Implements A11Y-1.2, A11Y-1.3, A11Y-1.4, A11Y-3.3, A11Y-4.2, and OD-3.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Check whether a parsed key name is safe against prototype pollution.
 * @param {string} key
 * @param {number} lineNo
 */
function assertSafeKey(key, lineNo) {
  if (!key) {
    throw new SyntaxError(`YAML line ${lineNo}: empty mapping key`);
  }
  if (key === "<<") {
    throw new SyntaxError(`YAML line ${lineNo}: YAML merge keys (<<) are not supported`);
  }
  if (FORBIDDEN_KEYS.has(key)) {
    throw new SyntaxError(`YAML line ${lineNo}: forbidden key '${key}'`);
  }
}

/**
 * Strip comments from a single raw YAML line outside quotes, rejecting tabs and
 * unterminated quotes.
 * @param {string} raw
 * @param {number} lineNo
 * @returns {string}
 */
function stripYamlComments(raw, lineNo) {
  let inSingle = false;
  let inDouble = false;
  let end = raw.length;
  // Track whether a quoted scalar (or flow collection) may start at the current
  // position so apostrophes/quotes inside plain scalars stay literal.
  let canStartToken = true;
  let atSequencePrefix = true;
  let seenMappingSep = false;
  const flowStack = [];

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inSingle) {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
          canStartToken = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        if (i + 1 >= raw.length) {
          throw new SyntaxError(`YAML line ${lineNo}: unterminated escape in double-quoted string`);
        }
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
        canStartToken = false;
      }
      continue;
    }

    if (ch === "\t") {
      throw new SyntaxError(`YAML line ${lineNo}: tabs are not allowed in YAML syntax`);
    }
    if (ch === "#" && (i === 0 || raw[i - 1] === " ")) {
      end = i;
      break;
    }
    if (ch === " ") {
      continue;
    }

    if (canStartToken && ch === "'") {
      inSingle = true;
      canStartToken = false;
      atSequencePrefix = false;
      continue;
    }
    if (canStartToken && ch === '"') {
      inDouble = true;
      canStartToken = false;
      atSequencePrefix = false;
      continue;
    }

    if (flowStack.length > 0) {
      const top = flowStack[flowStack.length - 1];
      if (canStartToken && (ch === "[" || ch === "{")) {
        flowStack.push({ kind: ch, expectingKey: ch === "{" });
        canStartToken = true;
        continue;
      }
      if (ch === "]" || ch === "}") {
        flowStack.pop();
        canStartToken = false;
        continue;
      }
      if (ch === ",") {
        if (top.kind === "{") {
          top.expectingKey = true;
        }
        canStartToken = true;
        continue;
      }
      if (ch === ":" && top.kind === "{" && top.expectingKey) {
        top.expectingKey = false;
        canStartToken = true;
        continue;
      }
      canStartToken = false;
      continue;
    }

    if (atSequencePrefix && ch === "-" && (i + 1 === raw.length || raw[i + 1] === " ")) {
      atSequencePrefix = false;
      canStartToken = true;
      continue;
    }

    atSequencePrefix = false;

    if (canStartToken && (ch === "[" || ch === "{")) {
      flowStack.push({ kind: ch, expectingKey: ch === "{" });
      canStartToken = true;
      continue;
    }
    if (!seenMappingSep && ch === ":" && (i + 1 === raw.length || raw[i + 1] === " ")) {
      seenMappingSep = true;
      canStartToken = true;
      continue;
    }

    canStartToken = false;
  }

  if (inSingle || inDouble) {
    throw new SyntaxError(`YAML line ${lineNo}: unterminated quoted string`);
  }

  return raw.slice(0, end).trimEnd();
}

/**
 * Tokenize raw YAML text into non-empty lines with line number, indent, and content.
 * @param {string} text
 * @returns {Array<{lineNo: number, indent: number, content: string}>}
 */
function tokenizeYamlLines(text) {
  const rawLines = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const entries = [];
  let seenDocStart = false;
  let seenDocEnd = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNo = i + 1;
    const cleaned = stripYamlComments(rawLines[i], lineNo);
    const trimmed = cleaned.trimStart();
    if (trimmed === "") {
      continue;
    }
    const indent = cleaned.length - trimmed.length;
    if (indent === 0 && trimmed === "---") {
      if (seenDocStart || entries.length > 0 || seenDocEnd) {
        throw new SyntaxError(`YAML line ${lineNo}: multi-document YAML is not supported`);
      }
      seenDocStart = true;
      continue;
    }
    if (indent === 0 && trimmed === "...") {
      seenDocEnd = true;
      continue;
    }
    if (seenDocEnd) {
      throw new SyntaxError(`YAML line ${lineNo}: unexpected content after YAML document end marker`);
    }
    entries.push({ lineNo, indent, content: trimmed });
  }

  return entries;
}

/**
 * Unescape a double-quoted YAML scalar string.
 * @param {string} inner
 * @param {number} lineNo
 * @returns {string}
 */
function unescapeDoubleQuoted(inner, lineNo) {
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i += 1;
    const esc = inner[i];
    switch (esc) {
      case '"':
      case "\\":
      case "/":
        out += esc;
        break;
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case "b":
        out += "\b";
        break;
      case "f":
        out += "\f";
        break;
      case "u": {
        const hex = inner.slice(i + 1, i + 5);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          throw new SyntaxError(`YAML line ${lineNo}: invalid \\u escape sequence`);
        }
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 4;
        break;
      }
      default:
        throw new SyntaxError(`YAML line ${lineNo}: unsupported escape '\\${esc}'`);
    }
  }
  return out;
}

/**
 * Parse a quoted string starting at `raw[startIdx]`, returning `{ value, nextIndex }`.
 * @param {string} raw
 * @param {number} startIdx
 * @param {number} lineNo
 * @returns {{ value: string, nextIndex: number }}
 */
function readQuotedString(raw, startIdx, lineNo) {
  const quote = raw[startIdx];
  if (quote === "'") {
    let value = "";
    for (let i = startIdx + 1; i < raw.length; i += 1) {
      if (raw[i] === "'") {
        if (raw[i + 1] === "'") {
          value += "'";
          i += 1;
        } else {
          return { value, nextIndex: i + 1 };
        }
      } else {
        value += raw[i];
      }
    }
    throw new SyntaxError(`YAML line ${lineNo}: unterminated single-quoted string`);
  }

  let inner = "";
  for (let i = startIdx + 1; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\") {
      if (i + 1 >= raw.length) {
        throw new SyntaxError(`YAML line ${lineNo}: unterminated escape in double-quoted string`);
      }
      inner += ch + raw[i + 1];
      i += 1;
    } else if (ch === '"') {
      return { value: unescapeDoubleQuoted(inner, lineNo), nextIndex: i + 1 };
    } else {
      inner += ch;
    }
  }
  throw new SyntaxError(`YAML line ${lineNo}: unterminated double-quoted string`);
}

/**
 * Parse a single-line flow collection (`[...]` or `{...}`), failing closed on syntax errors.
 * @param {string} raw
 * @param {number} lineNo
 * @returns {unknown}
 */
function parseFlowCollection(raw, lineNo) {
  let pos = 0;

  function skipWs() {
    while (pos < raw.length && raw[pos] === " ") {
      pos += 1;
    }
  }

  function readFlowValue() {
    skipWs();
    if (pos >= raw.length) {
      throw new SyntaxError(`YAML line ${lineNo}: unexpected end of flow value`);
    }
    const ch = raw[pos];
    if (ch === "[") return readFlowArray();
    if (ch === "{") return readFlowObject();
    if (ch === '"' || ch === "'") {
      const { value, nextIndex } = readQuotedString(raw, pos, lineNo);
      pos = nextIndex;
      return value;
    }
    let end = pos;
    while (end < raw.length && raw[end] !== "," && raw[end] !== "]" && raw[end] !== "}" && raw[end] !== ":") {
      end += 1;
    }
    // Allow colons in unquoted scalars like URLs inside flow arrays when not followed by space
    while (end < raw.length && raw[end] === ":" && raw[end + 1] !== " " && raw[end + 1] !== undefined) {
      end += 1;
      while (end < raw.length && raw[end] !== "," && raw[end] !== "]" && raw[end] !== "}" && raw[end] !== ":") {
        end += 1;
      }
    }
    const token = raw.slice(pos, end).trim();
    pos = end;
    if (token === "") {
      throw new SyntaxError(`YAML line ${lineNo}: empty flow item`);
    }
    return convertUnquotedScalar(token, lineNo);
  }

  function readFlowArray() {
    pos += 1; // '['
    const items = [];
    skipWs();
    if (raw[pos] === "]") {
      pos += 1;
      return items;
    }
    while (pos < raw.length) {
      items.push(readFlowValue());
      skipWs();
      if (raw[pos] === ",") {
        pos += 1;
        skipWs();
        if (raw[pos] === "]") {
          pos += 1;
          return items;
        }
        continue;
      }
      if (raw[pos] === "]") {
        pos += 1;
        return items;
      }
      throw new SyntaxError(`YAML line ${lineNo}: expected ',' or ']' in flow array`);
    }
    throw new SyntaxError(`YAML line ${lineNo}: unclosed '[' in flow array`);
  }

  function readFlowObject() {
    pos += 1; // '{'
    const obj = {};
    skipWs();
    if (raw[pos] === "}") {
      pos += 1;
      return obj;
    }
    while (pos < raw.length) {
      skipWs();
      let key;
      if (raw[pos] === '"' || raw[pos] === "'") {
        const res = readQuotedString(raw, pos, lineNo);
        key = res.value;
        pos = res.nextIndex;
      } else {
        const colonIdx = raw.indexOf(":", pos);
        if (colonIdx === -1) {
          throw new SyntaxError(`YAML line ${lineNo}: missing ':' in flow object`);
        }
        key = raw.slice(pos, colonIdx).trim();
        if (/^[&*!]/.test(key)) {
          throw new SyntaxError(`YAML line ${lineNo}: unsupported YAML anchor, alias, or tag`);
        }
        if (/[,{}\[\]\s"']/.test(key)) {
          throw new SyntaxError(`YAML line ${lineNo}: invalid unquoted key '${key}' in flow object`);
        }
        pos = colonIdx;
      }
      assertSafeKey(key, lineNo);
      skipWs();
      if (raw[pos] !== ":") {
        throw new SyntaxError(`YAML line ${lineNo}: expected ':' after key '${key}' in flow object`);
      }
      pos += 1;
      if (Object.hasOwn(obj, key)) {
        throw new SyntaxError(`YAML line ${lineNo}: duplicate key '${key}'`);
      }
      obj[key] = readFlowValue();
      skipWs();
      if (raw[pos] === ",") {
        pos += 1;
        skipWs();
        if (raw[pos] === "}") {
          pos += 1;
          return obj;
        }
        continue;
      }
      if (raw[pos] === "}") {
        pos += 1;
        return obj;
      }
      throw new SyntaxError(`YAML line ${lineNo}: expected ',' or '}' in flow object`);
    }
    throw new SyntaxError(`YAML line ${lineNo}: unclosed '{' in flow object`);
  }

  const parsed = raw[0] === "[" ? readFlowArray() : readFlowObject();
  skipWs();
  if (pos !== raw.length) {
    throw new SyntaxError(`YAML line ${lineNo}: unexpected trailing characters after flow collection`);
  }
  return parsed;
}

/**
 * Convert an unquoted YAML token into JS scalar, rejecting unsupported YAML syntax.
 * @param {string} v
 * @param {number} lineNo
 * @returns {string|number|boolean|null}
 */
function convertUnquotedScalar(v, lineNo) {
  if (/^[&*!]/.test(v)) {
    throw new SyntaxError(`YAML line ${lineNo}: unsupported YAML anchor, alias, or tag`);
  }
  if (/^[|>][+-0-9]*$/.test(v)) {
    throw new SyntaxError(`YAML line ${lineNo}: unsupported YAML block scalar`);
  }
  if (/:(?:\s|$)/.test(v)) {
    throw new SyntaxError(
      `YAML line ${lineNo}: plain scalar cannot contain ': ' or end with ':' (quote the value)`,
    );
  }
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "null" || v === "~") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(v)) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return v;
}

/**
 * Parse a YAML scalar or single-line flow value.
 * @param {string} raw
 * @param {number} lineNo
 * @returns {unknown}
 */
function parseScalar(raw, lineNo) {
  const v = raw.trim();
  if (v === "") return null;
  if (v[0] === '"' || v[0] === "'") {
    const { value, nextIndex } = readQuotedString(v, 0, lineNo);
    if (v.slice(nextIndex).trim() !== "") {
      throw new SyntaxError(`YAML line ${lineNo}: unexpected trailing content after quoted string`);
    }
    return value;
  }
  if (v[0] === "[" || v[0] === "{") {
    return parseFlowCollection(v, lineNo);
  }
  return convertUnquotedScalar(v, lineNo);
}

/**
 * Split a `key: value` mapping line outside quotes. Returns `null` if no valid
 * mapping separator is present (`:` at end-of-line or followed by space).
 * @param {string} content
 * @param {number} lineNo
 * @returns {{ key: string, rest: string } | null}
 */
function splitMappingLine(content, lineNo) {
  if (content[0] === "{" || content[0] === "[") {
    return null;
  }
  if (content[0] === '"' || content[0] === "'") {
    const { value, nextIndex } = readQuotedString(content, 0, lineNo);
    const after = content.slice(nextIndex);
    const trimmedAfter = after.trimStart();
    if (!trimmedAfter.startsWith(":")) {
      return null;
    }
    if (trimmedAfter.length > 1 && trimmedAfter[1] !== " ") {
      return null;
    }
    assertSafeKey(value, lineNo);
    return { key: value, rest: trimmedAfter.slice(1).trim() };
  }

  for (let i = 0; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === "'" || ch === '"') {
      break;
    }
    if (ch === ":" && (i + 1 === content.length || content[i + 1] === " ")) {
      const rawKey = content.slice(0, i).trim();
      if (/^[&*!]/.test(rawKey)) {
        throw new SyntaxError(`YAML line ${lineNo}: unsupported YAML anchor, alias, or tag`);
      }
      assertSafeKey(rawKey, lineNo);
      return { key: rawKey, rest: content.slice(i + 1).trim() };
    }
  }

  return null;
}

/**
 * Check if a line starts a block sequence item (`-` or `- ...`).
 * @param {string} content
 * @returns {boolean}
 */
function isSequenceLine(content) {
  return content === "-" || content.startsWith("- ");
}

/**
 * Strict fail-closed YAML subset parser supporting mappings, nested mappings,
 * sequences of scalars/mappings, inline single-line flow collections, and
 * quote-aware `#` comment stripping. Rejects tabs, anchors, aliases, tags,
 * merge keys, duplicate keys, prototype-pollution keys, and syntax errors.
 *
 * @param {string} text
 * @returns {unknown}
 */
export function parseYaml(text) {
  if (typeof text !== "string") {
    throw new TypeError("YAML input must be a string");
  }

  const entries = tokenizeYamlLines(text);
  if (entries.length === 0) {
    return {};
  }

  let index = 0;

  function parseBlock(minIndent) {
    const first = entries[index];
    if (!first) return null;
    if (first.indent < minIndent) {
      throw new SyntaxError(`YAML line ${first.lineNo}: unexpected indentation`);
    }
    return isSequenceLine(first.content) ? parseList(first.indent) : parseMap(first.indent);
  }

  function parseList(expectedIndent) {
    const out = [];
    while (index < entries.length) {
      const entry = entries[index];
      if (entry.indent < expectedIndent) break;
      if (entry.indent > expectedIndent) {
        throw new SyntaxError(`YAML line ${entry.lineNo}: unexpected indentation in sequence`);
      }
      if (!isSequenceLine(entry.content)) break;

      const afterDashRaw = entry.content.slice(1);
      const leadingAfterDash = afterDashRaw.length - afterDashRaw.trimStart().length;
      const afterDash = afterDashRaw.trimStart();

      if (afterDash === "") {
        index += 1;
        const next = entries[index];
        if (next && next.indent > expectedIndent) {
          out.push(parseBlock(next.indent));
        } else {
          out.push(null);
        }
        continue;
      }

      const inlinePair = splitMappingLine(afterDash, entry.lineNo);
      if (inlinePair) {
        const itemIndent = expectedIndent + 1 + leadingAfterDash;
        index += 1;
        out.push(parseMap(itemIndent, { lineNo: entry.lineNo, indent: itemIndent, content: afterDash }));
      } else {
        out.push(parseScalar(afterDash, entry.lineNo));
        index += 1;
      }
    }
    return out;
  }

  function parseMap(expectedIndent, firstVirtualEntry = null) {
    const out = {};

    const consumeEntry = (entry, advanceIndex) => {
      const pair = splitMappingLine(entry.content, entry.lineNo);
      if (!pair) {
        throw new SyntaxError(`YAML line ${entry.lineNo}: expected 'key: value' mapping entry`);
      }
      if (Object.hasOwn(out, pair.key)) {
        throw new SyntaxError(`YAML line ${entry.lineNo}: duplicate key '${pair.key}'`);
      }
      if (advanceIndex) {
        index += 1;
      }
      if (pair.rest === "") {
        const next = entries[index];
        if (next && next.indent > expectedIndent) {
          out[pair.key] = parseBlock(next.indent);
        } else if (next && next.indent === expectedIndent && isSequenceLine(next.content)) {
          out[pair.key] = parseList(expectedIndent);
        } else {
          out[pair.key] = null;
        }
      } else {
        out[pair.key] = parseScalar(pair.rest, entry.lineNo);
      }
    };

    if (firstVirtualEntry) {
      consumeEntry(firstVirtualEntry, false);
    }

    while (index < entries.length) {
      const entry = entries[index];
      if (entry.indent < expectedIndent) break;
      if (entry.indent > expectedIndent) {
        throw new SyntaxError(`YAML line ${entry.lineNo}: unexpected indentation`);
      }
      if (isSequenceLine(entry.content)) break;
      consumeEntry(entry, true);
    }

    return out;
  }

  const root = isSequenceLine(entries[0].content)
    ? parseList(entries[0].indent)
    : splitMappingLine(entries[0].content, entries[0].lineNo)
      ? parseMap(entries[0].indent)
      : (() => {
          const only = entries[0];
          index += 1;
          return parseScalar(only.content, only.lineNo);
        })();

  if (index < entries.length) {
    throw new SyntaxError(
      `YAML line ${entries[index].lineNo}: unexpected trailing content or mixed block types`,
    );
  }

  return root;
}

export const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 720 });
export const DEFAULT_WAIT_ON_TIMEOUT_MS = 60000;
export const DEFAULT_DIFF_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

const COMMAND_KEYS = ["build", "preview"];
const UI_ONLY_KEYS = [
  "build",
  "preview",
  "urls",
  "wait_on",
  "wait_on_timeout",
  "timeout",
  "viewport",
  "starting_state",
];
const ALLOWED_TOP_LEVEL_KEYS = new Set(["ui", "rationale", ...UI_ONLY_KEYS]);

/**
 * Return true if value is a non-null plain object (not an array).
 * @param {unknown} val
 * @returns {val is Record<string, unknown>}
 */
function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

/**
 * Return true if value is a non-empty string after trimming whitespace.
 * @param {unknown} val
 * @returns {val is string}
 */
function isNonEmptyString(val) {
  return typeof val === "string" && val.trim().length > 0;
}

/**
 * Return true if value is a positive finite number.
 * @param {unknown} val
 * @returns {val is number}
 */
function isPositiveFiniteNumber(val) {
  return typeof val === "number" && Number.isFinite(val) && val > 0;
}

/**
 * Build a fail-closed `undeclared` validation result.
 * @param {string[]} errors
 * @param {boolean} [hasCommands=false]
 */
function undeclaredResult(errors, hasCommands = false) {
  return {
    mode: "undeclared",
    valid: false,
    hasCommands,
    rationale: null,
    config: null,
    error: errors.join("; "),
    errors,
  };
}

/**
 * Validate optional `viewport` block, defaulting to 1280x720.
 * @param {unknown} rawViewport
 * @param {string[]} errors
 * @returns {{ width: number, height: number }}
 */
function validateViewport(rawViewport, errors) {
  if (rawViewport === undefined) {
    return { ...DEFAULT_VIEWPORT };
  }
  if (!isPlainObject(rawViewport)) {
    errors.push("ui:true 'viewport' must be an object with positive integer width and height");
    return { ...DEFAULT_VIEWPORT };
  }
  const { width, height } = rawViewport;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    errors.push("ui:true 'viewport' requires positive integer 'width' and 'height'");
    return { ...DEFAULT_VIEWPORT };
  }
  return { width, height };
}

/**
 * Validate optional `wait_on` and readiness timeout fields.
 * @param {Record<string, unknown>} doc
 * @param {string[]} errors
 * @returns {{ waitOn: string | null, waitOnTimeoutMs: number }}
 */
function validateWaitOn(doc, errors) {
  const topWaitOnTimeout = Object.hasOwn(doc, "wait_on_timeout") ? doc.wait_on_timeout : undefined;
  const topTimeout = Object.hasOwn(doc, "timeout") ? doc.timeout : undefined;

  if (topWaitOnTimeout !== undefined && !isPositiveFiniteNumber(topWaitOnTimeout)) {
    errors.push("ui:true 'wait_on_timeout' must be a positive finite number");
  }
  if (topTimeout !== undefined && !isPositiveFiniteNumber(topTimeout)) {
    errors.push("ui:true 'timeout' must be a positive finite number");
  }
  if (
    topWaitOnTimeout !== undefined &&
    topTimeout !== undefined &&
    topWaitOnTimeout !== topTimeout
  ) {
    errors.push("ui:true 'wait_on_timeout' and 'timeout' conflict");
  }

  const resolvedTopTimeout =
    isPositiveFiniteNumber(topWaitOnTimeout)
      ? topWaitOnTimeout
      : isPositiveFiniteNumber(topTimeout)
        ? topTimeout
        : undefined;

  if (!Object.hasOwn(doc, "wait_on") || doc.wait_on === undefined) {
    return {
      waitOn: null,
      waitOnTimeoutMs: resolvedTopTimeout ?? DEFAULT_WAIT_ON_TIMEOUT_MS,
    };
  }

  const rawWaitOn = doc.wait_on;
  if (typeof rawWaitOn === "string") {
    if (!isNonEmptyString(rawWaitOn)) {
      errors.push("ui:true 'wait_on' must be a non-empty string or object");
      return { waitOn: null, waitOnTimeoutMs: resolvedTopTimeout ?? DEFAULT_WAIT_ON_TIMEOUT_MS };
    }
    return {
      waitOn: rawWaitOn.trim(),
      waitOnTimeoutMs: resolvedTopTimeout ?? DEFAULT_WAIT_ON_TIMEOUT_MS,
    };
  }

  if (isPlainObject(rawWaitOn)) {
    if (!isNonEmptyString(rawWaitOn.url)) {
      errors.push("ui:true 'wait_on.url' must be a non-empty string");
    }
    const objTimeout = Object.hasOwn(rawWaitOn, "timeout")
      ? rawWaitOn.timeout
      : Object.hasOwn(rawWaitOn, "timeout_ms")
        ? rawWaitOn.timeout_ms
        : undefined;
    if (objTimeout !== undefined && !isPositiveFiniteNumber(objTimeout)) {
      errors.push("ui:true 'wait_on.timeout' must be a positive finite number");
    }
    if (
      objTimeout !== undefined &&
      Object.hasOwn(rawWaitOn, "timeout") &&
      Object.hasOwn(rawWaitOn, "timeout_ms") &&
      rawWaitOn.timeout !== rawWaitOn.timeout_ms
    ) {
      errors.push("ui:true 'wait_on.timeout' and 'wait_on.timeout_ms' conflict");
    }
    if (
      objTimeout !== undefined &&
      resolvedTopTimeout !== undefined &&
      objTimeout !== resolvedTopTimeout
    ) {
      errors.push("ui:true 'wait_on.timeout' conflicts with top-level timeout");
    }
    return {
      waitOn: isNonEmptyString(rawWaitOn.url) ? rawWaitOn.url.trim() : null,
      waitOnTimeoutMs:
        (isPositiveFiniteNumber(objTimeout) ? objTimeout : undefined) ??
        resolvedTopTimeout ??
        DEFAULT_WAIT_ON_TIMEOUT_MS,
    };
  }

  errors.push("ui:true 'wait_on' must be a non-empty string or object");
  return { waitOn: null, waitOnTimeoutMs: resolvedTopTimeout ?? DEFAULT_WAIT_ON_TIMEOUT_MS };
}

/**
 * Validate optional `starting_state` identifier or configuration object.
 * @param {unknown} rawState
 * @param {string[]} errors
 * @returns {string | Record<string, unknown> | null}
 */
function validateStartingState(rawState, errors) {
  if (rawState === undefined) {
    return null;
  }
  if (typeof rawState === "string") {
    if (!isNonEmptyString(rawState)) {
      errors.push("ui:true 'starting_state' string must be non-empty");
      return null;
    }
    return rawState.trim();
  }
  if (isPlainObject(rawState)) {
    if (Object.keys(rawState).length === 0) {
      errors.push("ui:true 'starting_state' object must not be empty");
      return null;
    }
    return rawState;
  }
  errors.push("ui:true 'starting_state' must be a non-empty string or object");
  return null;
}

/**
 * Check whether a parsed YAML document declares `build` or `preview` commands.
 * @param {unknown} doc
 * @returns {boolean}
 */
function docHasCommandKeys(doc) {
  if (!isPlainObject(doc)) return false;
  return COMMAND_KEYS.some((k) => Object.hasOwn(doc, k) && doc[k] !== undefined && doc[k] !== null);
}

/**
 * Validate head `.a11y.yml` text against A11Y-1.2, A11Y-1.3, and A11Y-1.4.
 * Missing, empty, or schema-invalid config always fails closed as `mode: "undeclared"`.
 *
 * @param {string | null | undefined} rawYaml
 * @returns {{
 *   mode: "ui:true" | "ui:false" | "undeclared",
 *   valid: boolean,
 *   hasCommands: boolean,
 *   rationale: string | null,
 *   config: Record<string, unknown> | null,
 *   error: string | null,
 *   errors: string[]
 * }}
 */
export function validateA11yConfig(rawYaml) {
  if (rawYaml == null || String(rawYaml).trim() === "") {
    return undeclaredResult([
      "undeclared: .a11y.yml is missing or empty; declare ui:true (build/preview/urls) or ui:false (rationale)",
    ]);
  }

  let doc;
  try {
    doc = parseYaml(String(rawYaml));
  } catch (err) {
    return undeclaredResult([`invalid .a11y.yml: ${err.message}`]);
  }

  if (!isPlainObject(doc) || Object.keys(doc).length === 0) {
    return undeclaredResult(["undeclared: .a11y.yml must be a non-empty YAML mapping"]);
  }

  const hasCommands = docHasCommandKeys(doc);

  if (typeof doc.ui !== "boolean") {
    return undeclaredResult(
      ["undeclared: .a11y.yml must set boolean 'ui: true' or 'ui: false'"],
      hasCommands,
    );
  }

  const errors = Object.keys(doc)
    .filter((key) => !ALLOWED_TOP_LEVEL_KEYS.has(key))
    .map((key) => `unrecognized .a11y.yml key '${key}' (A11Y-1.4)`);

  if (doc.ui === false) {
    if (!isNonEmptyString(doc.rationale)) {
      errors.push("ui:false requires a non-empty 'rationale' string (A11Y-1.3)");
    }
    for (const key of UI_ONLY_KEYS) {
      if (Object.hasOwn(doc, key) && doc[key] !== undefined) {
        errors.push(`ui:false declaration must not include '${key}'`);
      }
    }
    if (errors.length > 0) {
      return undeclaredResult(errors, hasCommands);
    }
    const rationale = doc.rationale.trim();
    return {
      mode: "ui:false",
      valid: true,
      hasCommands: false,
      rationale,
      config: { ui: false, rationale },
      error: null,
      errors: [],
    };
  }

  // doc.ui === true
  if (!isNonEmptyString(doc.build)) {
    errors.push("ui:true requires a non-empty 'build' string (A11Y-1.2)");
  }
  if (!isNonEmptyString(doc.preview)) {
    errors.push("ui:true requires a non-empty 'preview' string (A11Y-1.2)");
  }
  if (
    !Array.isArray(doc.urls) ||
    doc.urls.length === 0 ||
    !doc.urls.every((u) => isNonEmptyString(u))
  ) {
    errors.push("ui:true requires a non-empty 'urls[]' array of non-empty strings (A11Y-1.2)");
  }

  const viewport = validateViewport(
    Object.hasOwn(doc, "viewport") ? doc.viewport : undefined,
    errors,
  );
  const { waitOn, waitOnTimeoutMs } = validateWaitOn(doc, errors);
  const startingState = validateStartingState(
    Object.hasOwn(doc, "starting_state") ? doc.starting_state : undefined,
    errors,
  );

  if (errors.length > 0) {
    return undeclaredResult(errors, hasCommands);
  }

  return {
    mode: "ui:true",
    valid: true,
    hasCommands: true,
    rationale: null,
    config: {
      ui: true,
      build: doc.build.trim(),
      preview: doc.preview.trim(),
      urls: doc.urls.map((u) => u.trim()),
      waitOn,
      waitOnTimeoutMs,
      viewport,
      startingState,
    },
    error: null,
    errors: [],
  };
}

const NON_SERVING_DIR_RE =
  /(^|\/)(?:specs|\.kiro\/specs|tests?|__tests__|\.github)\//i;
const DOC_DIR_RE = /(^|\/)docs?\//i;
const WEB_SERVING_EXT_RE =
  /\.(?:html?|xhtml|jsx|tsx|vue|svelte|astro|css|scss|sass|less|ejs|hbs|handlebars|pug|njk|liquid|erb)$/i;
const WEB_FRAMEWORK_FILE_RE =
  /(^|\/)(?:index\.html?|next\.config\.[^/]+|vite\.config\.[^/]+|astro\.config\.[^/]+|svelte\.config\.[^/]+|nuxt\.config\.[^/]+|tailwind\.config\.[^/]+|webpack\.config\.[^/]+|nginx\.conf|Caddyfile)$/i;
const WEB_SERVING_DIR_RE =
  /^(?:src\/)?(?:public|static|pages|app|views|templates|components|frontend|web|client)\//i;
const NON_CODE_DOC_EXT_RE = /\.(?:md|mdx|rst|txt|json|ya?ml|toml|lock|map)$/i;

/**
 * Identify added files that likely serve or render a web UI (A11Y-1.3).
 *
 * @param {string[] | null | undefined} addedFiles
 * @returns {string[]}
 */
export function detectWebServingDrift(addedFiles) {
  if (!Array.isArray(addedFiles) || addedFiles.length === 0) {
    return [];
  }
  const seen = new Set();
  const hits = [];
  for (const raw of addedFiles) {
    if (typeof raw !== "string" || raw.trim() === "") continue;
    const p = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    if (seen.has(p)) continue;
    if (NON_SERVING_DIR_RE.test(p)) continue;
    const inServingRoot = WEB_SERVING_DIR_RE.test(p);
    if (!inServingRoot && DOC_DIR_RE.test(p)) continue;
    if (
      WEB_SERVING_EXT_RE.test(p) ||
      WEB_FRAMEWORK_FILE_RE.test(p) ||
      (inServingRoot && !NON_CODE_DOC_EXT_RE.test(p))
    ) {
      seen.add(p);
      hits.push(p);
    }
  }
  return hits;
}

/**
 * Compare trusted base `.a11y.yml` vs head `.a11y.yml` and PR diff metadata to
 * determine classification mode, OD-3 review path, drift warning, and §7/§4
 * owner-proof requirement (A11Y-1.2, A11Y-1.3, A11Y-1.4, A11Y-3.3, OD-3).
 *
 * @param {{
 *   baseConfigRaw?: string | null,
 *   headConfigRaw?: string | null,
 *   changedFiles?: string[] | null,
 *   addedFiles?: string[] | null,
 *   exemptChanged?: boolean
 * }} params
 */
export function classifyConfigChange({
  baseConfigRaw = null,
  headConfigRaw = null,
  changedFiles = null,
  addedFiles = null,
  exemptChanged = false,
} = {}) {
  const head = validateA11yConfig(headConfigRaw);
  const basePresent = baseConfigRaw !== null && baseConfigRaw !== undefined;
  const base = basePresent ? validateA11yConfig(baseConfigRaw) : null;

  const normalizedChanged = Array.isArray(changedFiles)
    ? changedFiles.map((f) => String(f).replace(/\\/g, "/").replace(/^\.\//, ""))
    : null;

  const hasExemptDiff =
    Boolean(exemptChanged) ||
    (normalizedChanged !== null && normalizedChanged.includes(".a11y-exempt.yml"));

  const isUiDowngrade = Boolean(base && base.mode === "ui:true" && head.mode === "ui:false");
  const isUiUpgrade = Boolean(base && base.mode === "ui:false" && head.mode === "ui:true");
  const isFirstCommandFreeNoUi = Boolean(!basePresent && head.mode === "ui:false" && !head.hasCommands);
  const hasOtherChangedFiles =
    normalizedChanged !== null && normalizedChanged.some((f) => f !== ".a11y.yml");
  const isDeclarationOnlyDiff =
    normalizedChanged !== null &&
    normalizedChanged.length > 0 &&
    normalizedChanged.every((f) => f === ".a11y.yml");

  const requiresOwnerProof = isUiDowngrade || hasExemptDiff;
  const ownerNoticeRequired = isFirstCommandFreeNoUi || isUiDowngrade;

  const qualifiesLighterOd3 =
    isFirstCommandFreeNoUi && !hasExemptDiff && isDeclarationOnlyDiff;
  const reviewPath = qualifiesLighterOd3 ? "lighter-od3" : "ordinary";

  const driftFiles = head.mode === "ui:false" ? detectWebServingDrift(addedFiles) : [];
  const driftWarning =
    driftFiles.length > 0
      ? `ui:false declaration has added web-serving file(s): ${driftFiles.join(", ")} — update .a11y.yml to ui:true if serving UI (A11Y-1.3)`
      : null;

  const reasons = [];
  if (head.mode === "undeclared") reasons.push("undeclared-config");
  if (head.hasCommands) reasons.push("command-bearing-config");
  if (isFirstCommandFreeNoUi) reasons.push("first-no-ui-declaration");
  if (isFirstCommandFreeNoUi && hasOtherChangedFiles) reasons.push("mixed-pr");
  if (isUiUpgrade) reasons.push("ui-false-to-true");
  if (isUiDowngrade) reasons.push("ui-downgrade");
  if (hasExemptDiff) reasons.push("exempt-file-changed");
  if (
    basePresent &&
    head.valid &&
    !isUiUpgrade &&
    !isUiDowngrade &&
    baseConfigRaw !== headConfigRaw
  ) {
    reasons.push("existing-declaration-update");
  }

  return {
    mode: head.mode,
    valid: head.valid,
    config: head.config,
    rationale: head.rationale,
    baseMode: base ? base.mode : "absent",
    reviewPath,
    ownerNoticeRequired,
    requiresOwnerProof,
    driftFiles,
    driftWarning,
    reasons,
    error: head.error,
    errors: head.errors,
  };
}

const REF_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

/**
 * Validate slash-separated git ref path segments, rejecting traversal, `.lock`
 * components, and unsafe characters.
 * @param {string} refPath
 */
function validateRefSegments(refPath) {
  if (!refPath || refPath.startsWith("/") || refPath.endsWith("/") || refPath.includes("//")) {
    throw new Error(`Invalid git ref '${refPath}'`);
  }
  const segments = refPath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.endsWith(".") || seg.endsWith(".lock")) {
      throw new Error(`Invalid git ref segment '${seg}'`);
    }
    if (!REF_SEGMENT_RE.test(seg)) {
      throw new Error(`Unsafe characters in git ref '${refPath}'`);
    }
  }
}

/**
 * Validate and normalize a PR base branch reference strictly to
 * `refs/remotes/origin/<branch>`, rejecting git option/range/traversal injection.
 *
 * @param {string} baseRef
 * @returns {string}
 */
export function resolveTrustedBaseRef(baseRef) {
  if (typeof baseRef !== "string") {
    throw new TypeError("Base ref must be a string");
  }
  const trimmed = baseRef.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\s\0]/.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid base ref '${baseRef}'`);
  }

  let branch = trimmed;
  if (branch.startsWith("refs/remotes/origin/")) {
    branch = branch.slice("refs/remotes/origin/".length);
  } else if (branch.startsWith("refs/heads/")) {
    branch = branch.slice("refs/heads/".length);
  } else if (branch.startsWith("origin/")) {
    branch = branch.slice("origin/".length);
  } else if (branch.startsWith("refs/")) {
    throw new Error(`Untrusted base ref namespace '${baseRef}'`);
  }

  if (!branch || branch === "HEAD" || branch === "FETCH_HEAD") {
    throw new Error(`Invalid base branch '${baseRef}'`);
  }
  validateRefSegments(branch);
  return `refs/remotes/origin/${branch}`;
}

/**
 * Validate a git head ref (HEAD, SHA, branch, or refs/*), rejecting option/range injection.
 * @param {string} headRef
 * @returns {string}
 */
function validateHeadRef(headRef) {
  if (typeof headRef !== "string") {
    throw new TypeError("Head ref must be a string");
  }
  const trimmed = headRef.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\s\0]/.test(trimmed) || trimmed.includes("..")) {
    throw new Error(`Invalid head ref '${headRef}'`);
  }
  if (trimmed === "HEAD" || /^[0-9a-f]{7,64}$/i.test(trimmed)) {
    return trimmed;
  }
  validateRefSegments(trimmed);
  return trimmed;
}

/**
 * Execute git with explicit argument array (no shell interpolation).
 * @param {string} repoDir
 * @param {string[]} args
 * @param {{ maxBuffer?: number }} [options]
 * @returns {string}
 */
function runGit(repoDir, args, options = {}) {
  const execOpts = {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  };
  if (options.maxBuffer !== undefined) {
    execOpts.maxBuffer = options.maxBuffer;
  }
  return execFileSync("git", args, execOpts);
}

/**
 * Resolve an exact full git ref (e.g. `refs/remotes/origin/<branch>`) without
 * `rev-parse` fallback namespaces, and verify the target object is a commit.
 * @param {string} repoDir
 * @param {string} exactRef
 * @returns {string}
 */
function resolveExactGitCommitRef(repoDir, exactRef) {
  const out = runGit(repoDir, ["show-ref", "--verify", "--hash", exactRef]).trim();
  if (!/^[0-9a-f]{40,64}$/i.test(out)) {
    throw new Error(`Unable to resolve exact ref '${exactRef}'`);
  }
  const objType = runGit(repoDir, ["cat-file", "-t", out]).trim();
  if (objType !== "commit") {
    throw new Error(`Trusted ref '${exactRef}' does not point to a commit (type=${objType})`);
  }
  return out;
}

/**
 * Resolve a git ref to a verified commit SHA, failing closed if absent.
 * @param {string} repoDir
 * @param {string} ref
 * @returns {string}
 */
function resolveGitCommit(repoDir, ref) {
  const out = runGit(repoDir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).trim();
  if (!/^[0-9a-f]{40,64}$/i.test(out)) {
    throw new Error(`Unable to resolve commit for '${ref}'`);
  }
  return out;
}

/**
 * Read a regular file blob from a git commit tree, rejecting symlinks and non-blobs.
 * @param {string} repoDir
 * @param {string} commitSha
 * @param {string} relPath
 * @returns {{ exists: boolean, content: string | null, blobSha: string | null }}
 */
function readGitRegularFile(repoDir, commitSha, relPath) {
  const treeOut = runGit(repoDir, ["ls-tree", "--full-tree", "-z", commitSha, "--", relPath]);
  if (!treeOut) {
    return { exists: false, content: null, blobSha: null };
  }
  const entry = treeOut.split("\0").find(Boolean);
  if (!entry) {
    return { exists: false, content: null, blobSha: null };
  }
  const tabIdx = entry.indexOf("\t");
  if (tabIdx === -1) {
    throw new Error(`Malformed git ls-tree output for '${relPath}'`);
  }
  const [mode, type, blobSha] = entry.slice(0, tabIdx).trim().split(/\s+/);
  if (type !== "blob" || (mode !== "100644" && mode !== "100755")) {
    throw new Error(
      `Refusing to read non-regular file '${relPath}' at ${commitSha} (mode=${mode}, type=${type})`,
    );
  }
  const content = runGit(repoDir, ["cat-file", "blob", blobSha]);
  return { exists: true, content, blobSha };
}

/**
 * List changed and newly added files between merge-base and head commit with `--no-renames`.
 * Uses an explicit large `maxBuffer` and fails closed with a clear diagnostic rather than
 * routing on a partial path list.
 * @param {string} repoDir
 * @param {string} mergeBaseCommit
 * @param {string} headCommit
 * @param {number} [maxBuffer=DEFAULT_DIFF_MAX_BUFFER_BYTES]
 * @returns {{ changedFiles: string[], addedFiles: string[] }}
 */
function listGitDiffFiles(
  repoDir,
  mergeBaseCommit,
  headCommit,
  maxBuffer = DEFAULT_DIFF_MAX_BUFFER_BYTES,
) {
  if (!Number.isInteger(maxBuffer) || maxBuffer <= 0) {
    throw new RangeError(`maxDiffBufferBytes must be a positive integer (got ${maxBuffer})`);
  }
  let out;
  try {
    out = runGit(
      repoDir,
      [
        "-c",
        "diff.relative=false",
        "diff",
        "--name-status",
        "--no-renames",
        "--ignore-submodules=none",
        "-z",
        mergeBaseCommit,
        headCommit,
      ],
      { maxBuffer },
    );
  } catch (err) {
    if (err?.code === "ENOBUFS") {
      throw new Error(
        `git diff --name-status output exceeded ${maxBuffer} bytes (maxBuffer); refusing to route on a partial changed-file list`,
        { cause: err },
      );
    }
    throw err;
  }

  if (out.length === 0) {
    return { changedFiles: [], addedFiles: [] };
  }
  if (!out.endsWith("\0")) {
    throw new Error(
      "Truncated git diff --name-status output; refusing to route on a partial changed-file list",
    );
  }

  const tokens = out.slice(0, -1).split("\0");
  if (tokens.length % 2 !== 0) {
    throw new Error(
      "Malformed git diff --name-status output; refusing to route on a partial changed-file list",
    );
  }
  const changedFiles = [];
  const addedFiles = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const status = tokens[i];
    const filePath = tokens[i + 1];
    if (!status || !filePath) continue;
    changedFiles.push(filePath);
    if (status === "A") {
      addedFiles.push(filePath);
    }
  }
  return { changedFiles, addedFiles };
}

/**
 * Read active `.a11y-exempt.yml` from an already-resolved trusted base commit snapshot.
 * @param {string} repoDir
 * @param {string} trustedRef
 * @param {string} displayRef
 * @param {string} commitSha
 * @returns {{
 *   exists: boolean,
 *   ref: string,
 *   displayRef: string,
 *   commitSha: string,
 *   content: string | null
 * }}
 */
function readBaseExemptionsAtCommit(repoDir, trustedRef, displayRef, commitSha) {
  const file = readGitRegularFile(repoDir, commitSha, ".a11y-exempt.yml");
  return {
    exists: file.exists,
    ref: trustedRef,
    displayRef,
    commitSha,
    content: file.content,
  };
}

/**
 * Read active `.a11y-exempt.yml` strictly from the current trusted `origin/<base_ref>`
 * tip, ignoring PR head and stale `pull_request.base.sha` (A11Y-4.2, A11Y-3.3).
 *
 * @param {{ repoDir?: string, baseRef?: string }} [options]
 * @returns {{
 *   exists: boolean,
 *   ref: string,
 *   displayRef: string,
 *   commitSha: string,
 *   content: string | null
 * }}
 */
export function readBaseExemptions({ repoDir = process.cwd(), baseRef = "main" } = {}) {
  const trustedRef = resolveTrustedBaseRef(baseRef);
  const displayRef = trustedRef.replace(/^refs\/remotes\//, "");
  const commitSha = resolveExactGitCommitRef(repoDir, trustedRef);
  return readBaseExemptionsAtCommit(repoDir, trustedRef, displayRef, commitSha);
}

/**
 * Classify a git repository at `headRef` against trusted `origin/<base_ref>` tip:
 * compares base vs head `.a11y.yml` for OD-3 review routing, validates head `.a11y.yml`
 * fail-closed, checks web-serving drift, flags §7/§4 owner proof requirements, and
 * reads active `.a11y-exempt.yml` exclusively from `origin/<base_ref>` tip.
 *
 * @param {{ repoDir?: string, baseRef?: string, headRef?: string }} [options]
 */
export function classifyRepository({
  repoDir = process.cwd(),
  baseRef = "main",
  headRef = "HEAD",
  maxDiffBufferBytes = DEFAULT_DIFF_MAX_BUFFER_BYTES,
} = {}) {
  const trustedRef = resolveTrustedBaseRef(baseRef);
  const displayRef = trustedRef.replace(/^refs\/remotes\//, "");
  const validHeadRef = validateHeadRef(headRef);

  const baseCommit = resolveExactGitCommitRef(repoDir, trustedRef);
  const headCommit = resolveGitCommit(repoDir, validHeadRef);
  const mergeBaseCommit = runGit(repoDir, ["merge-base", baseCommit, headCommit]).trim();
  if (!/^[0-9a-f]{40,64}$/i.test(mergeBaseCommit)) {
    throw new Error(`Unable to determine merge-base between ${displayRef} and ${validHeadRef}`);
  }

  const { changedFiles, addedFiles } = listGitDiffFiles(
    repoDir,
    mergeBaseCommit,
    headCommit,
    maxDiffBufferBytes,
  );
  const baseA11y = readGitRegularFile(repoDir, baseCommit, ".a11y.yml");
  const headA11y = readGitRegularFile(repoDir, headCommit, ".a11y.yml");
  const baseExemptions = readBaseExemptionsAtCommit(repoDir, trustedRef, displayRef, baseCommit);

  const classification = classifyConfigChange({
    baseConfigRaw: baseA11y.content,
    headConfigRaw: headA11y.content,
    changedFiles,
    addedFiles,
  });

  return {
    ...classification,
    trustedBaseRef: trustedRef,
    baseDisplayRef: displayRef,
    baseCommit,
    headRef: validHeadRef,
    headCommit,
    mergeBaseCommit,
    changedFiles,
    addedFiles,
    baseExemptions,
  };
}

/**
 * Escape untrusted values for GitHub Actions workflow commands (`::warning::`, etc.).
 * @param {unknown} value
 * @returns {string}
 */
export function escapeWorkflowCommandValue(value) {
  return String(value ?? "")
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

/**
 * Format a single `$GITHUB_OUTPUT` entry, using CSPRNG heredoc delimiters when
 * multiline or explicitly requested for untrusted text fields.
 * @param {string} key
 * @param {unknown} value
 * @param {boolean} [forceHeredoc=false]
 * @returns {string}
 */
function formatGithubOutputEntry(key, value, forceHeredoc = false) {
  const normalized = String(value ?? "").replace(/\r\n?/g, "\n");
  if (!forceHeredoc && !normalized.includes("\n")) {
    return `${key}=${normalized}`;
  }
  let delimiter;
  do {
    delimiter = `ghadelimiter_${crypto.randomBytes(16).toString("hex")}`;
  } while (normalized.includes(delimiter));
  return `${key}<<${delimiter}\n${normalized}\n${delimiter}`;
}

/**
 * Format classification output fields for `$GITHUB_OUTPUT` safely without
 * unguarded multiline key=value injection.
 *
 * @param {ReturnType<typeof classifyConfigChange> & Record<string, unknown>} result
 * @returns {string}
 */
export function formatGithubOutputs(result) {
  const entries = [
    formatGithubOutputEntry("mode", result.mode ?? "undeclared"),
    formatGithubOutputEntry("valid", String(Boolean(result.valid))),
    formatGithubOutputEntry("base_mode", result.baseMode ?? "absent"),
    formatGithubOutputEntry("review_path", result.reviewPath ?? "ordinary"),
    formatGithubOutputEntry("owner_notice_required", String(Boolean(result.ownerNoticeRequired))),
    formatGithubOutputEntry("requires_owner_proof", String(Boolean(result.requiresOwnerProof))),
    formatGithubOutputEntry("rationale", result.rationale ?? "", Boolean(result.rationale)),
    formatGithubOutputEntry("drift_warning", result.driftWarning ?? "", Boolean(result.driftWarning)),
    formatGithubOutputEntry("drift_files", JSON.stringify(result.driftFiles ?? [])),
    formatGithubOutputEntry("config_json", result.config ? JSON.stringify(result.config) : ""),
    formatGithubOutputEntry("error", result.error ?? "", Boolean(result.error)),
    formatGithubOutputEntry("reasons", JSON.stringify(result.reasons ?? [])),
    formatGithubOutputEntry("base_commit", result.baseCommit ?? ""),
    formatGithubOutputEntry("head_commit", result.headCommit ?? ""),
    formatGithubOutputEntry("merge_base_commit", result.mergeBaseCommit ?? ""),
    formatGithubOutputEntry(
      "base_exemptions_exists",
      String(Boolean(result.baseExemptions?.exists)),
    ),
    formatGithubOutputEntry("base_exemptions_ref", result.baseExemptions?.displayRef ?? ""),
    formatGithubOutputEntry(
      "base_exemptions_content",
      result.baseExemptions?.content ?? "",
      Boolean(result.baseExemptions?.content),
    ),
  ];
  return `${entries.join("\n")}\n`;
}

/**
 * Parse CLI arguments for `scripts/accessibility/classify.js`.
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  const opts = {
    repoDir: process.cwd(),
    baseRef: process.env.GITHUB_BASE_REF || "main",
    headRef: "HEAD",
    githubOutput: process.env.GITHUB_OUTPUT || null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") {
      opts.help = true;
      continue;
    }
    const needValue = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for option '${flag}'`);
      }
      i += 1;
      return argv[i];
    };
    switch (flag) {
      case "--repo":
        opts.repoDir = path.resolve(needValue());
        break;
      case "--base-ref":
        opts.baseRef = needValue();
        break;
      case "--head-ref":
        opts.headRef = needValue();
        break;
      case "--github-output":
        opts.githubOutput = needValue();
        break;
      default:
        throw new Error(`Unknown CLI option '${flag}'`);
    }
  }
  return opts;
}

/**
 * Write formatted outputs to `$GITHUB_OUTPUT`, refusing live and dangling symlinks.
 * @param {string} outputPath
 * @param {string} payload
 */
function writeGithubOutputFile(outputPath, payload) {
  const resolved = path.resolve(outputPath);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write GITHUB_OUTPUT through symlink '${outputPath}'`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(resolved, flags, 0o600);
    const buf = Buffer.from(payload, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw new Error(`Refusing to write GITHUB_OUTPUT through symlink '${outputPath}'`);
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/**
 * CLI entrypoint for `node scripts/accessibility/classify.js`.
 * @param {string[]} argv
 * @returns {number}
 */
export function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write(
      "Usage: classify.js [--repo <dir>] [--base-ref <ref>] [--head-ref <ref>] [--github-output <path>]\n",
    );
    return 0;
  }

  const result = classifyRepository({
    repoDir: opts.repoDir,
    baseRef: opts.baseRef,
    headRef: opts.headRef,
  });

  if (opts.githubOutput) {
    writeGithubOutputFile(opts.githubOutput, formatGithubOutputs(result));
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);

  if (result.driftWarning && process.env.GITHUB_ACTIONS === "true") {
    process.stdout.write(`::warning::${escapeWorkflowCommandValue(result.driftWarning)}\n`);
  }

  return result.valid && result.mode !== "undeclared" ? 0 : 1;
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  try {
    process.exitCode = runCli();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}
