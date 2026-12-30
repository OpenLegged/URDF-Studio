/**
 * Xacro Parser - Basic xacro processing for browser environment
 *
 * Supports:
 * - <xacro:property> definitions
 * - ${...} variable substitution
 * - <xacro:include> (requires file content map)
 * - <xacro:macro> definitions and calls
 * - <xacro:insert_block> block parameter expansion
 * - <xacro:if> / <xacro:unless> conditionals
 * - <xacro:arg> for command-line style arguments
 * - Data-only Python expressions, YAML dictionaries and palette list comprehensions
 *
 * Limitations:
 * - $(find package) only supports path resolution inside imported file map
 * - Arbitrary Python functions are not executed; unresolved material colors fail explicitly
 */

import { type RobotImportRecoveryDiagnostic, type RobotState } from '@/types';
import { attachParserRecoveryDiagnostics } from '@/core/parsers/recoveryDiagnostics';
import { evaluateDataExpression } from './expressionEvaluation';
import { loadXacroYaml } from './yamlLoader';
import { parseURDF } from '@/core/parsers/urdf/parser';

export interface XacroArgs {
  [key: string]: string;
}

export interface XacroFileMap {
  [path: string]: string;
}

interface XacroContext {
  properties: Map<string, unknown>;
  propertyOrigins: Map<string, { raw: string; basePath: string }>;
  macros: Map<string, { params: string[]; body: string; namespace?: string }>;
  args: XacroArgs;
  fileMap: XacroFileMap;
  includeFileIndex: XacroIncludeFileIndex;
  basePath: string;
  includeStack: string[];
  previewIncludePaths?: Set<string>;
  recoveryDiagnostics: RobotImportRecoveryDiagnostic[];
}

export interface ProcessedXacroResult {
  content: string;
  recoveryDiagnostics: RobotImportRecoveryDiagnostic[];
}

interface XacroIncludeFileKey {
  original: string;
  normalized: string;
}

interface XacroIncludeFileIndex {
  normalizedKeys: XacroIncludeFileKey[];
  byNormalizedPath: Map<string, XacroIncludeFileKey>;
}

const XACRO_ROBOT_OPEN_TAG_RE = /<\s*xacro:robot\b/gi;
const XACRO_ROBOT_CLOSE_TAG_RE = /<\s*\/\s*xacro:robot\s*>/gi;
const ROBOT_WRAPPER_OPEN_TAG_RE = /<\s*(?:xacro:)?robot\b[^>]*>/gi;
const ROBOT_WRAPPER_CLOSE_TAG_RE = /<\s*\/\s*(?:xacro:)?robot\s*>/gi;

function addXacroRecoveryDiagnostic(
  ctx: XacroContext,
  diagnostic: Omit<RobotImportRecoveryDiagnostic, 'severity' | 'category'>
    & Partial<Pick<RobotImportRecoveryDiagnostic, 'severity' | 'category'>>,
): void {
  ctx.recoveryDiagnostics.push({
    severity: diagnostic.severity ?? 'warning',
    category: diagnostic.category ?? 'source',
    ...diagnostic,
  });
}

function resolveContextValue(identifier: string, ctx: XacroContext): unknown {
  if (ctx.properties.has(identifier)) {
    return ctx.properties.get(identifier);
  }

  if (ctx.args[identifier] !== undefined) {
    return ctx.args[identifier];
  }

  return undefined;
}

function stringifyExpressionResult(result: unknown): string | null {
  if (typeof result === 'string') return result;
  if (typeof result === 'number') return Number.isFinite(result) ? String(result) : null;
  if (typeof result === 'boolean') return result ? 'true' : 'false';
  if (result === null) return '';
  return null;
}

function coerceExpressionTruthy(result: unknown): boolean {
  if (typeof result === 'boolean') return result;
  if (typeof result === 'number') return Number.isFinite(result) && result !== 0;
  if (typeof result === 'string') {
    const normalized = result
      .replace(/^['"]|['"]$/g, '')
      .trim()
      .toLowerCase();
    if (!normalized) return false;
    return !['false', '0', 'none', 'no', 'off', 'null'].includes(normalized);
  }
  return Boolean(result);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function evaluateExpression(expr: string, ctx: XacroContext): unknown | undefined {
  try {
    return evaluateDataExpression(expr, {
      resolve: (name) => {
        const value = resolveContextValue(name, ctx);
        if (typeof value !== 'string') return value;
        if (value === 'True') return true;
        if (value === 'False') return false;
        if (value === 'None') return null;
        return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim())
          ? Number(value) : value;
      },
      arg: (name) => ctx.args[name],
      loadYaml: (filename) => loadXacroYaml(filename, ctx.basePath, ctx.fileMap),
    });
  } catch (error) {
    // Incomplete editor drafts can still show their other, resolvable source tabs.
    if (ctx.previewIncludePaths) return undefined;
    // YAML dependencies must not silently become an all-black, apparently valid model.
    if (/\b(?:xacro\.)?load_yaml\s*\(/.test(expr)) throw error;
    return undefined;
  }
}

function unwrapExpression(value: string): string | null {
  const trimmed = value.trim();
  const match = trimmed.match(/^\$\{([\s\S]+)\}$/);
  return match ? match[1].trim() : null;
}

/**
 * Check if content is a xacro file
 */
export function isXacro(content: string): boolean {
  return (
    content.includes('xacro:') || content.includes('xmlns:xacro') || /\$\{[^}]+\}/.test(content)
  );
}

/**
 * Preprocess XML content to fix common issues
 */
function preprocessXML(content: string): string {
  // Remove complete XML comments first, then clean any orphan '-->' tails.
  // Some third-party xacro files contain broken comment tails like '</link> -->'.
  content = content.replace(/<!--[\s\S]*?-->/g, '');
  content = content.replace(/-->/g, '');

  // Remove XML declaration if it's not at the start (after comments)
  // Find if there's an XML declaration after content
  const xmlDeclMatch = content.match(/(<\?xml[^?]*\?>)/);
  if (xmlDeclMatch) {
    const declIndex = content.indexOf(xmlDeclMatch[1]);
    // Check if there's non-whitespace content before the declaration
    const beforeDecl = content.substring(0, declIndex).trim();
    if (beforeDecl.length > 0) {
      // Remove the declaration as it's in an invalid position
      content = content.replace(xmlDeclMatch[1], '');
    }
  }

  return content.trim();
}

function normalizeXacroRobotRootTags(content: string): string {
  return content
    .replace(XACRO_ROBOT_OPEN_TAG_RE, '<robot')
    .replace(XACRO_ROBOT_CLOSE_TAG_RE, '</robot>');
}

function addMissingXacroNamespace(content: string): string {
  if (!content.includes('xacro:') || /\bxmlns:xacro\s*=/.test(content)) {
    return content;
  }
  return content.replace(
    /<robot\b([^>]*)>/,
    '<robot$1 xmlns:xacro="http://www.ros.org/wiki/xacro">',
  );
}

function getXmlParseError(content: string): string | null {
  const xmlDoc = new DOMParser().parseFromString(content, 'text/xml');
  return xmlDoc.querySelector('parsererror')?.textContent?.trim() || null;
}

function assertTopLevelXacroDocument(content: string): void {
  const xmlDoc = new DOMParser().parseFromString(content, 'text/xml');
  const parseError = xmlDoc.querySelector('parsererror');
  if (parseError) {
    throw new Error(`[Xacro] Malformed top-level XML: ${parseError.textContent?.trim() || 'unknown XML error'}`);
  }
  if (xmlDoc.documentElement?.tagName !== 'robot') {
    throw new Error('[Xacro] No <robot> root element found.');
  }
}

function stripRobotWrapperTags(content: string): string {
  return content.replace(ROBOT_WRAPPER_OPEN_TAG_RE, '').replace(ROBOT_WRAPPER_CLOSE_TAG_RE, '');
}

/**
 * Parse xacro:arg elements to get default values
 */
function parseXacroArgs(content: string): Map<string, string> {
  const args = new Map<string, string>();
  const argRegex = /<xacro:arg\b([^>]*?)\/>/g;

  let match: RegExpExecArray | null;
  while ((match = argRegex.exec(content)) !== null) {
    const attrs = match[1];
    const nameMatch = attrs.match(/\bname=["']([^"']+)["']/);
    const defaultMatch = attrs.match(/\bdefault=["']([^"']*)["']/);
    if (nameMatch && defaultMatch) {
      args.set(nameMatch[1], defaultMatch[1]);
    }
  }

  return args;
}

function parseXmlAttributeMap(attrs: string): Map<string, string> {
  const parsed = new Map<string, string>();
  const attrRegex = /([A-Za-z_][\w:.-]*)\s*=\s*(["'])(.*?)\2/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrs)) !== null) {
    parsed.set(match[1], match[3]);
  }
  return parsed;
}

/**
 * Parse xacro:property elements
 */
function qualifyXacroSymbol(name: string, namespace = ''): string {
  return namespace ? `${namespace}.${name}` : name;
}

function parseProperties(content: string, ctx: XacroContext, namespace = ''): void {
  for (const [name, value] of parseXacroArgs(content)) {
    if (ctx.args[name] === undefined) ctx.args[name] = value;
  }
  // Match the enclosing quote, allowing Python strings and extra Xacro attributes.
  const pattern = /<xacro:property\b((?:[^"'>]|"[^"]*"|'[^']*')*)(?:\/>|>([^<]*)<\/xacro:property>)/g;
  for (const match of content.matchAll(pattern)) {
    const attrs = parseXmlAttributeMap(match[1]);
    const name = attrs.get('name');
    const raw = attrs.get('value') ?? match[2]?.trim();
    if (!name || raw === undefined) continue;
    const key = qualifyXacroSymbol(name, namespace);
    const prior = ctx.propertyOrigins.get(key);
    const basePath = prior?.raw === raw ? prior.basePath : ctx.basePath;
    ctx.propertyOrigins.set(key, { raw, basePath });
    const propertyCtx = { ...ctx, basePath };
    const value = raw.replace(/\$\(arg\s+([^)]+)\)/g, (match, arg: string) => ctx.args[arg.trim()] ?? match);
    const expression = unwrapExpression(value);
    const evaluated = expression === null ? undefined : evaluateExpression(expression, propertyCtx);
    ctx.properties.set(key, evaluated === undefined ? substituteVariables(value, propertyCtx) : evaluated);
  }
}

/**
 * Parse xacro:macro definitions
 */
function parseMacros(content: string, ctx: XacroContext, namespace = ''): void {
  // Match both parameterized and parameterless macro definitions.
  const macroRegex =
    /<xacro:macro\s+name=["']([^"']+)["'](?:\s+params=["']([^"']*)["'])?\s*>([\s\S]*?)<\/xacro:macro>/g;

  let match: RegExpExecArray | null;
  while ((match = macroRegex.exec(content)) !== null) {
    const name = match[1];
    const paramsStr = match[2] ?? '';
    const body = match[3];

    // Parse params - handle default values like "param:=default"
    const params = paramsStr.split(/\s+/).filter((param) => param.length > 0);

    ctx.macros.set(qualifyXacroSymbol(name, namespace), {
      params,
      body,
      ...(namespace ? { namespace } : {}),
    });
  }
}

function stripMacroDefinitions(content: string): string {
  return content.replace(
    /<xacro:macro\s+name=["'][^"']+["'](?:\s+params=["'][^"']*["'])?\s*>[\s\S]*?<\/xacro:macro>/g,
    '',
  );
}

/**
 * Substitute ${...} variables
 */
function substituteVariables(content: string, ctx: XacroContext): string {
  // Declarations are evaluated by parseProperties in their source-file scope.
  // Re-evaluating their attributes after include expansion would resolve YAML
  // relative to the caller instead of the file that declared the property.
  if (content.includes('<xacro:property')) {
    const parts = content.split(/(<xacro:property\b(?:[^"'>]|"[^"]*"|'[^']*')*(?:\/>|>[^<]*<\/xacro:property>))/g);
    if (parts.length > 1) return parts.map(part => part.startsWith('<xacro:property') ? part : substituteVariables(part, ctx))
      .join('');
  }
  // Replace $(arg name) with arg value
  content = content.replace(/\$\(arg\s+([^)]+)\)/g, (_, name) => {
    const argName = name.trim();
    if (ctx.args[argName] !== undefined) {
      return ctx.args[argName];
    }
    // Check if there's a default from xacro:arg
    return stringifyExpressionResult(ctx.properties.get(argName)) ?? `$(arg ${argName})`;
  });

  // Replace ${...} expressions
  content = content.replace(/\$\{([^}]+)\}/g, (match, expr) => {
    const trimmedExpr = expr.trim();

    // Simple variable lookup
    if (ctx.properties.has(trimmedExpr)) {
      return stringifyExpressionResult(ctx.properties.get(trimmedExpr)) ?? match;
    }

    // Check args
    if (ctx.args[trimmedExpr] !== undefined) {
      return ctx.args[trimmedExpr];
    }

    const evaluated = evaluateExpression(trimmedExpr, ctx);
    const serialized = evaluated === undefined ? null : stringifyExpressionResult(evaluated);
    if (serialized !== null) {
      return serialized;
    }

    // Return original if we can't resolve
    return match;
  });

  return content;
}

function normalizePath(path: string): string {
  const slashNormalized = path.replace(/\\/g, '/').replace(/\/+/g, '/').trim();
  const parts = slashNormalized.split('/').filter(Boolean);
  const resolved: string[] = [];

  for (const part of parts) {
    if (part === '.') continue;
    if (part === '..') {
      resolved.pop();
      continue;
    }
    resolved.push(part);
  }

  return resolved.join('/');
}

function createIncludeFileIndex(fileMap: XacroFileMap): XacroIncludeFileIndex {
  const normalizedKeys = Object.keys(fileMap).map((key) => ({
    original: key,
    normalized: normalizePath(key),
  }));
  const byNormalizedPath = new Map<string, XacroIncludeFileKey>();

  for (const key of normalizedKeys) {
    if (!byNormalizedPath.has(key.normalized)) {
      byNormalizedPath.set(key.normalized, key);
    }
  }

  return { normalizedKeys, byNormalizedPath };
}

function createXacroContext(args: XacroArgs, fileMap: XacroFileMap, basePath: string): XacroContext {
  return {
    properties: new Map(),
    propertyOrigins: new Map(),
    macros: new Map(),
    args: { ...args },
    fileMap,
    includeFileIndex: createIncludeFileIndex(fileMap),
    basePath: normalizePath(basePath),
    includeStack: [],
    recoveryDiagnostics: [],
  };
}

/**
 * Find a file in the file map with fuzzy path matching
 */
function findFileInMap(filename: string, ctx: XacroContext): string | null {
  const resolvedFilename = substituteVariables(filename, ctx).trim()
    .replace(/^\$\(dirname\)[/\\]/, '');

  // Avoid guessing tabs for incomplete drafts. Keep legacy import recovery unchanged.
  if (ctx.previewIncludePaths && /\$\{|\$\((?!find\s)/.test(resolvedFilename)) return null;

  // Extract package name and relative path from $(find package)/path
  const findMatch = resolvedFilename.match(/\$\(find\s+([^)]+)\)(.*)$/);
  let packageName = '';
  let relativePath = resolvedFilename;

  if (findMatch) {
    packageName = findMatch[1].trim();
    relativePath = findMatch[2] || '';
  }

  // Keep ".." until the reference has been joined to the including file's directory.
  const reference = relativePath.replace(/^\//, '');
  relativePath = normalizePath(reference);
  const normalizedBasePath = normalizePath(ctx.basePath);
  const { normalizedKeys, byNormalizedPath } = ctx.includeFileIndex;

  // Strategy 1: Look for package/relativePath pattern in file map keys
  if (packageName) {
    const searchPattern = normalizePath(
      relativePath ? `${packageName}/${relativePath}` : packageName,
    );

    for (const key of normalizedKeys) {
      // Match paths like "workspace/pkg_name/path/to/file.xacro"
      // when searching for "pkg_name/path/to/file.xacro"
      if (key.normalized === searchPattern || key.normalized.endsWith(`/${searchPattern}`)) {
        return key.original;
      }
    }

    // If package is explicitly requested and not found, don't fall back
    // to fuzzy package-agnostic matching (prevents circular self-include).
    return null;
  }

  // Try exact paths through the bundle root before suffix or basename fallbacks.
  if (relativePath) {
    const baseParts = normalizedBasePath.split('/').filter(Boolean);
    for (let i = baseParts.length; i >= 0; i--) {
      const prefix = baseParts.slice(0, i).join('/');
      const tryPath = prefix ? normalizePath(`${prefix}/${reference}`) : relativePath;
      const found = byNormalizedPath.get(tryPath);
      if (found) {
        return found.original;
      }
    }
  }

  // Strategy 3: Fuzzy search - look for files ending with the relative path
  if (relativePath) {
    for (const key of normalizedKeys) {
      if (key.normalized === relativePath || key.normalized.endsWith('/' + relativePath)) {
        return key.original;
      }
    }
  }

  // Strategy 4: Search by filename only as last resort
  const justFilename = relativePath.split('/').pop() || '';
  if (justFilename && justFilename.includes('.')) {
    for (const key of normalizedKeys) {
      if (key.normalized.endsWith('/' + justFilename) || key.normalized === justFilename) {
        return key.original;
      }
    }
  }

  return null;
}

/** Use the parser's scope and include order, even for drafts without a valid XML root.
 * Only the output paths are deduplicated: a file can define several namespaces.
 */
export function collectXacroIncludePaths(
  content: string,
  rootPath: string,
  files: XacroFileMap,
): string[] {
  const ctx = createXacroContext({}, files, rootPath.split('/').slice(0, -1).join('/'));
  ctx.previewIncludePaths = new Set();
  ctx.includeStack.push(normalizePath(rootPath));
  expandXacroContent(preprocessXML(content), ctx);
  return [...ctx.previewIncludePaths];
}

/**
 * Process xacro:include elements
 */
function processIncludes(content: string, ctx: XacroContext): string {
  // Match both self-closing and block-style include tags.
  const includeRegex = /<xacro:include\b([^>]*?)(?:\/>|>\s*<\/xacro:include>)/g;

  return content.replace(includeRegex, (_match, attrsStr) => {
    const attrs = parseXmlAttributeMap(attrsStr);
    const filename = attrs.get('filename');
    if (!filename) {
      addXacroRecoveryDiagnostic(ctx, {
        code: 'xacro_include_missing_filename_omitted',
        message: 'A xacro include without a filename was omitted.',
        action: 'omitted',
        source: { tag: 'xacro:include', attribute: 'filename' },
      });
      return '';
    }
    const includeNamespace = attrs.get('ns')?.trim() ?? '';
    const resolvedFilename = substituteVariables(filename, ctx);
    const foundPath = findFileInMap(resolvedFilename, ctx);

    if (foundPath && (ctx.previewIncludePaths || ctx.fileMap[foundPath])) {
      const normalizedFoundPath = normalizePath(foundPath);
      if (ctx.includeStack.includes(normalizedFoundPath)) {
        addXacroRecoveryDiagnostic(ctx, {
          code: 'xacro_circular_include_omitted',
          message: `Circular include "${resolvedFilename}" was omitted.`,
          action: 'omitted',
          relatedIds: [resolvedFilename],
          source: { tag: 'xacro:include', name: resolvedFilename, attribute: 'filename' },
        });
        return '';
      }

      ctx.previewIncludePaths?.add(foundPath);

      // Recursively process the included file
      let includedContent = ctx.fileMap[foundPath];
      includedContent = preprocessXML(includedContent);
      includedContent = normalizeXacroRobotRootTags(includedContent);
      includedContent = addMissingXacroNamespace(includedContent);
      const includeParseError = ctx.previewIncludePaths ? null : getXmlParseError(includedContent);
      if (includeParseError) {
        addXacroRecoveryDiagnostic(ctx, {
          code: 'xacro_malformed_include_omitted',
          message: `Include "${resolvedFilename}" contained malformed XML and was omitted.`,
          action: 'omitted',
          relatedIds: [resolvedFilename],
          source: { tag: 'xacro:include', name: resolvedFilename, attribute: 'filename' },
        });
        return '';
      }

      // Update base path for nested includes
      const oldBasePath = ctx.basePath;
      const pathParts = normalizedFoundPath.split('/');
      pathParts.pop(); // Remove filename
      ctx.basePath = pathParts.join('/');
      ctx.includeStack.push(normalizedFoundPath);

      try {
        // Parse properties and macros from included file
        parseProperties(includedContent, ctx, includeNamespace);
        parseMacros(includedContent, ctx, includeNamespace);

        // Process nested includes
        includedContent = processIncludes(includedContent, ctx);
      } finally {
        ctx.includeStack.pop();
        ctx.basePath = oldBasePath;
      }

      // Remove robot tags from included content to avoid nesting
      includedContent = includedContent.replace(/<\?xml[^?]*\?>/g, '');
      includedContent = stripRobotWrapperTags(includedContent);

      return includedContent;
    }

    addXacroRecoveryDiagnostic(ctx, {
      code: 'xacro_missing_include_omitted',
      message: `Include file "${resolvedFilename}" was not found and was omitted.`,
      action: 'omitted',
      relatedIds: [resolvedFilename],
      source: { tag: 'xacro:include', name: resolvedFilename, attribute: 'filename' },
    });
    return '';
  });
}

/**
 * Expand macro calls
 */
function expandMacros(content: string, ctx: XacroContext): string {
  // Match <xacro:macroname ... /> or <xacro:macroname ...>...</xacro:macroname>
  for (const [macroName, macroDef] of ctx.macros) {
    const escapedMacroName = escapeRegExp(macroName);
    // Self-closing macro calls
    const selfClosingRegex = new RegExp(
      `<xacro:${escapedMacroName}(?=[\\s/>])((?:[^"'/>]|"[^"]*"|'[^']*')*)/>`,
      'g',
    );

    content = content.replace(selfClosingRegex, (_match, attrsStr) => {
      return expandMacroCall(macroName, attrsStr, '', macroDef, ctx);
    });

    // Block macro calls
    const blockRegex = new RegExp(
      `<xacro:${escapedMacroName}(?=[\\s>])([^>]*)>([\\s\\S]*?)</xacro:${escapedMacroName}>`,
      'g',
    );

    content = content.replace(blockRegex, (_match, attrsStr, innerContent) => {
      return expandMacroCall(macroName, attrsStr, innerContent, macroDef, ctx);
    });
  }

  return content;
}

/**
 * Expand a single macro call
 */
function expandMacroCall(
  _macroName: string,
  attrsStr: string,
  innerContent: string,
  macroDef: { params: string[]; body: string; namespace?: string },
  ctx: XacroContext,
): string {
  // Parse attributes
  const attrs: Map<string, string> = new Map();
  const attrRegex = /([A-Za-z_]\w*)\s*=\s*["']([^"']*)["']/g;
  const blockParams: Map<string, string> = new Map();
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(attrsStr)) !== null) {
    attrs.set(match[1], match[2]);
  }

  // Create local context with macro parameters
  const localCtx: XacroContext = {
    ...ctx,
    properties: new Map(ctx.properties),
    propertyOrigins: new Map(ctx.propertyOrigins),
  };
  if (macroDef.namespace) {
    const namespacePrefix = `${macroDef.namespace}.`;
    for (const [name, value] of ctx.properties) {
      if (name.startsWith(namespacePrefix)) {
        localCtx.properties.set(name.slice(namespacePrefix.length), value);
      }
    }
  }

  // Set parameter values
  for (const param of macroDef.params) {
    // Handle default values (param:=default or param:=^)
    const [paramName, defaultValue] = param.split(':=');
    const isBlockParam = paramName.startsWith('*') || paramName.endsWith('*');
    const cleanName = paramName.replace(/^[*]|[*]$/g, '');

    if (isBlockParam) {
      blockParams.set(cleanName, innerContent);
      continue;
    }

    if (attrs.has(cleanName)) {
      localCtx.properties.set(cleanName, attrs.get(cleanName)!);
    } else if (defaultValue !== undefined && defaultValue !== '^') {
      localCtx.properties.set(cleanName, defaultValue);
    }
  }

  let expandedBody = macroDef.body;

  // Replace legacy block placeholder with inner content before substitution.
  expandedBody = expandedBody.replace(/\$\{\*\}/g, innerContent);

  // Replace named xacro block insertion points (e.g. <xacro:insert_block name="origin"/>).
  expandedBody = expandedBody.replace(
    /<xacro:insert_block\s+name=["']([^"']+)["']\s*(?:\/>|>\s*<\/xacro:insert_block>)/g,
    (_insertBlockMatch, blockName) => blockParams.get(blockName) ?? '',
  );

  // Substitute variables after block insertion so the caller-provided block content
  // can reference the same macro-local properties and arguments as the macro body.
  expandedBody = substituteVariables(expandedBody, localCtx);

  return expandedBody;
}

/**
 * Process xacro:if and xacro:unless conditionals
 */
function processConditionals(content: string, ctx: XacroContext): string {
  const isTruthy = (rawCondition: string): boolean | null => {
    const directExpression = unwrapExpression(rawCondition);
    if (directExpression) {
      const evaluated = evaluateExpression(directExpression, ctx);
      if (evaluated !== undefined) {
        return coerceExpressionTruthy(evaluated);
      }
    }

    const value = substituteVariables(rawCondition, ctx).trim();

    const evaluated = evaluateExpression(value, ctx);
    if (evaluated !== undefined) {
      return coerceExpressionTruthy(evaluated);
    }

    const unresolvedArgOnly = value.match(/^\$\(arg\s+([^)]+)\)$/);
    if (unresolvedArgOnly) {
      return null;
    }

    // Avoid silently taking a branch when the condition still contains unresolved
    // xacro syntax. Failing fast keeps the import path debuggable.
    if (/\$\(|\$\{/.test(value)) {
      return null;
    }

    const normalized = value
      .replace(/^['"]|['"]$/g, '')
      .trim()
      .toLowerCase();
    if (!normalized) return false;

    return !['false', '0', 'none', 'no', 'off'].includes(normalized);
  };

  // Process xacro:if
  const ifRegex = /<xacro:if\s+value=(["'])([\s\S]*?)\1>([\s\S]*?)<\/xacro:if>/g;
  content = content.replace(ifRegex, (_match, _quote, conditionExpr, body) => {
    const condition = isTruthy(conditionExpr);
    if (condition === null) {
      addXacroRecoveryDiagnostic(ctx, {
        code: 'xacro_unresolved_condition_omitted',
        message: `A xacro:if block with unresolved condition "${conditionExpr}" was omitted.`,
        action: 'omitted',
        source: { tag: 'xacro:if', attribute: 'value' },
      });
      return '';
    }
    return condition ? body : '';
  });

  // Process xacro:unless
  const unlessRegex = /<xacro:unless\s+value=(["'])([\s\S]*?)\1>([\s\S]*?)<\/xacro:unless>/g;
  content = content.replace(unlessRegex, (_match, _quote, conditionExpr, body) => {
    const condition = isTruthy(conditionExpr);
    if (condition === null) {
      addXacroRecoveryDiagnostic(ctx, {
        code: 'xacro_unresolved_condition_omitted',
        message: `A xacro:unless block with unresolved condition "${conditionExpr}" was omitted.`,
        action: 'omitted',
        source: { tag: 'xacro:unless', attribute: 'value' },
      });
      return '';
    }
    return condition ? '' : body;
  });

  return content;
}

/**
 * Remove xacro-specific elements that shouldn't be in final output
 */
function cleanupXacroElements(content: string, ctx: XacroContext): string {
  // Remove xacro:property definitions
  content = content.replace(/<xacro:property[^>]*\/>/g, '');
  content = content.replace(/<xacro:property[^>]*>[\s\S]*?<\/xacro:property>/g, '');

  // Remove xacro:arg definitions
  content = content.replace(/<xacro:arg[^>]*\/>/g, '');

  // Remove xacro:macro definitions (they've been used for expansion)
  content = content.replace(/<xacro:macro[^>]*>[\s\S]*?<\/xacro:macro>/g, '');

  const hasUnresolvedContent = /<\s*\/?\s*xacro:|\$\{|\$\(/.test(content);
  if (hasUnresolvedContent) {
    const xmlDoc = new DOMParser().parseFromString(content, 'text/xml');
    const parseError = xmlDoc.querySelector('parsererror');
    if (parseError) {
      throw new Error(
        `[Xacro] Expanded output is malformed XML: ${parseError.textContent?.trim() || 'unknown XML error'}`,
      );
    }

    Array.from(xmlDoc.querySelectorAll('*')).forEach((element) => {
      if (!element.isConnected || !element.tagName.startsWith('xacro:')) return;
      const macroName = element.tagName.slice('xacro:'.length);
      addXacroRecoveryDiagnostic(ctx, {
        code: 'xacro_unresolved_macro_omitted',
        message: `Unresolved xacro construct "${macroName}" was omitted.`,
        action: 'omitted',
        relatedIds: macroName ? [macroName] : undefined,
        source: { tag: element.tagName, name: macroName || undefined },
      });
      element.remove();
    });

    const unresolvedPattern = /\$\{|\$\(/;
    Array.from(xmlDoc.querySelectorAll('*')).forEach((element) => {
      if (!element.isConnected) return;
      Array.from(element.attributes).forEach((attribute) => {
        if (!unresolvedPattern.test(attribute.value)) return;
        if (element.tagName === 'color' && attribute.name === 'rgba') {
          throw new Error(`[Xacro] Cannot resolve material color rgba="${attribute.value}". Check the imported YAML configuration and Xacro expressions.`);
        }
        addXacroRecoveryDiagnostic(ctx, {
          code: 'xacro_unresolved_substitution_omitted',
          message: `Unresolved xacro substitution in ${element.tagName}.${attribute.name} was omitted.`,
          action: 'omitted',
          source: {
            tag: element.tagName,
            name: element.getAttribute('name')?.trim() || undefined,
            attribute: attribute.name,
          },
        });
        element.removeAttribute(attribute.name);
      });

      Array.from(element.childNodes).forEach((node) => {
        if (node.nodeType !== 3 || !unresolvedPattern.test(node.textContent ?? '')) return;
        addXacroRecoveryDiagnostic(ctx, {
          code: 'xacro_unresolved_substitution_omitted',
          message: `Unresolved xacro text substitution in <${element.tagName}> was omitted.`,
          action: 'omitted',
          source: {
            tag: element.tagName,
            name: element.getAttribute('name')?.trim() || undefined,
          },
        });
        node.remove();
      });
    });

    content = xmlDoc.documentElement.outerHTML;
  }

  // Clean up xmlns:xacro attributes
  content = content.replace(/\s*xmlns:xacro="[^"]*"/g, '');

  // Clean up empty lines
  content = content.replace(/\n\s*\n\s*\n/g, '\n\n');

  return content;
}

function expandXacroContent(content: string, ctx: XacroContext): string {
  // Parse default args from xacro:arg elements
  const defaultArgs = parseXacroArgs(content);
  for (const [name, value] of defaultArgs) {
    if (ctx.args[name] === undefined) {
      ctx.args[name] = value;
    }
  }

  // Multiple passes to handle nested includes and macros
  let prevContent = '';
  let iterations = 0;
  const maxIterations = 10; // Prevent infinite loops

  while (content !== prevContent && iterations < maxIterations) {
    prevContent = content;
    iterations++;

    // Parse properties
    parseProperties(content, ctx);

    // Parse macros
    parseMacros(content, ctx);
    content = stripMacroDefinitions(content);

    // Process includes
    content = processIncludes(content, ctx);

    // Ordinary previews need only the include walk. Expand macro calls only when
    // a macro can emit further includes, and skip the final URDF conversion.
    if (ctx.previewIncludePaths) {
      const emitsIncludes = Array.from(ctx.macros.values()).some(
        (macro) => macro.body.includes('<xacro:include'),
      );
      if (!emitsIncludes) break;
    }

    // Included files can define additional properties/macros that must be
    // registered before we evaluate conditionals or expand call sites.
    parseProperties(content, ctx);
    parseMacros(content, ctx);
    content = stripMacroDefinitions(content);

    // Substitute variables
    content = substituteVariables(content, ctx);

    // Expand macros
    content = expandMacros(content, ctx);

    // Process conditionals
    content = processConditionals(content, ctx);
  }

  return content;
}

/**
 * Process xacro content and convert to URDF
 */
export function processXacroWithDiagnostics(
  content: string,
  args: XacroArgs = {},
  fileMap: XacroFileMap = {},
  basePath: string = '',
): ProcessedXacroResult {
  // Preprocess XML
  content = preprocessXML(content);
  content = normalizeXacroRobotRootTags(content);
  content = addMissingXacroNamespace(content);
  assertTopLevelXacroDocument(content);

  const ctx = createXacroContext(args, fileMap, basePath);

  content = expandXacroContent(content, ctx);

  // Final cleanup
  content = cleanupXacroElements(content, ctx);

  // Convert package:// paths to relative paths for browser compatibility
  content = content.replace(/package:\/\/([^\/]+)\/([^"'<>\s]+)/g, (_match, pkg, path) => {
    // Try to find the actual file in the file map
    const pathsToTry = [`${pkg}/${path}`, path, path.split('/').pop() || ''];

    for (const tryPath of pathsToTry) {
      if (ctx.fileMap[tryPath]) {
        return tryPath;
      }
    }

    // Search for matching path in file map, preferring keys from the correct package
    const fileMapKeys = Object.keys(ctx.fileMap);
    const suffix = '/' + path;
    const pkgSuffix = '/' + pkg + suffix;

    // First pass: prefer keys that contain the correct package name
    for (const key of fileMapKeys) {
      if (key.endsWith(pkgSuffix)) {
        return key;
      }
    }

    // Second pass: fall back to any key matching the relative path
    for (const key of fileMapKeys) {
      if (key.endsWith(path) || key.endsWith(suffix)) {
        return key;
      }
    }

    // Return just the relative path (mesh loader will handle it)
    return path;
  });

  return { content, recoveryDiagnostics: ctx.recoveryDiagnostics };
}

export function processXacro(
  content: string,
  args: XacroArgs = {},
  fileMap: XacroFileMap = {},
  basePath: string = '',
): string {
  return processXacroWithDiagnostics(content, args, fileMap, basePath).content;
}

export function isSourceOnlyXacroFragmentDocument(content: string): boolean {
  if (typeof DOMParser === 'undefined') return false;

  const document = new DOMParser().parseFromString(content, 'text/xml');
  const rootTagName = document.documentElement?.tagName?.toLowerCase() ?? '';
  return (
    document.querySelector('parsererror') === null
    && Boolean(rootTagName && rootTagName !== 'robot')
    && document.querySelector('link') === null
  );
}

/**
 * Parse xacro content and return RobotState
 */
export function parseXacro(
  content: string,
  args: XacroArgs = {},
  fileMap: XacroFileMap = {},
  basePath: string = '',
): RobotState | null {
  const processed = processXacroWithDiagnostics(content, args, fileMap, basePath);
  const robot = parseURDF(processed.content);
  if (!robot) {
    throw new Error('[Xacro] Processed output is not valid URDF.');
  }

  return attachParserRecoveryDiagnostics(
    {
      ...robot,
      inspectionContext: {
        ...robot.inspectionContext,
        sourceFormat: 'xacro',
      },
    },
    processed.recoveryDiagnostics,
  );
}

/**
 * Extract required xacro:arg names from content
 */
export function getXacroArgs(content: string): { name: string; defaultValue: string }[] {
  const args: { name: string; defaultValue: string }[] = [];
  const argRegex = /<xacro:arg\b([^>]*?)\/>/g;

  let match: RegExpExecArray | null;
  while ((match = argRegex.exec(content)) !== null) {
    const attrs = match[1];
    const nameMatch = attrs.match(/\bname=["']([^"']+)["']/);
    const defaultMatch = attrs.match(/\bdefault=["']([^"']*)["']/);
    if (nameMatch && defaultMatch) {
      args.push({ name: nameMatch[1], defaultValue: defaultMatch[1] });
    }
  }

  return args;
}
