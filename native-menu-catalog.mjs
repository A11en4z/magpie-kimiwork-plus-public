import { createHash } from 'node:crypto';

const NATIVE_ID_PREFIX = 'kimi-magpie-';
const MAX_MODEL_ID_LENGTH = 1024;
const MAX_SELECTION_COUNT = 500;
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const INPUT_MODALITIES = new Set(['text', 'image']);

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isModelId = value => typeof value === 'string' && value.length > 0
  && value.length <= MAX_MODEL_ID_LENGTH && /^[^\x00-\x20/]+\/[^\x00-\x20]+$/.test(value);
const error = (code, details = {}) => Object.assign(new Error(code), { code, ...details });
const own = (value, key) => isObject(value) && Object.hasOwn(value, key);
const arrayValue = value => Array.isArray(value) ? value : null;

function firstString(...values) {
  for (const value of values) if (typeof value === 'string' && value.trim()) return value.trim();
  return '';
}

function explicitBoolean(...values) {
  for (const value of values) if (typeof value === 'boolean') return value;
  return null;
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function catalogRows(catalog) {
  if (Array.isArray(catalog)) return catalog;
  if (!isObject(catalog)) throw error('native_menu_catalog_invalid');
  if (Array.isArray(catalog.data)) {
    if (catalog.has_more === true || catalog.data.length > 50000) throw error('native_menu_catalog_invalid');
    return catalog.data;
  }
  if (Array.isArray(catalog.models)) return catalog.models;
  throw error('native_menu_catalog_invalid');
}

function sourceRow(row) {
  if (isObject(row.catalogRow)) return row.catalogRow;
  if (isObject(row.source)) return row.source;
  return row;
}

function contextValue(row, source) {
  if (own(row.options, 'contextWindow')) return positiveInteger(row.options.contextWindow);
  for (const value of [source.contextWindow, source.context_window, source.context_length]) {
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  // normalized rows carry their explicit options DTO; do not reinterpret its
  // existing 131072 runtime fallback as an advertised context window.
  if (!isObject(row.options)) {
    return positiveInteger(source.runtime?.maxContextSize) ?? positiveInteger(source.maxContextSize);
  }
  return null;
}

function reasoningValues(row, source) {
  if (own(row.options, 'reasoningEfforts')) return arrayValue(row.options.reasoningEfforts) || [];
  if (own(row.runtime, 'supportEfforts')) return arrayValue(row.runtime.supportEfforts) || [];
  const direct = arrayValue(source.reasoning_efforts) || arrayValue(source.reasoningEfforts)
    || arrayValue(source.effort?.supported_levels);
  if (direct) return direct;
  const levels = arrayValue(source.supported_reasoning_levels);
  return levels ? levels.map(level => level?.effort).filter(value => typeof value === 'string') : [];
}

function reasoningValue(source, efforts) {
  const declared = explicitBoolean(source.reasoning, source.supports_reasoning);
  if (declared === false) return false;
  return declared === true || efforts.length > 0;
}

function inputModalities(row, source) {
  const values = arrayValue(source.input_modalities) || arrayValue(source.inputModalities)
    || arrayValue(source.modalities?.input);
  if (!values && arrayValue(row.runtime?.capabilities)?.includes('image_in')) return ['text', 'image'];
  if (!values) return undefined;
  const modalities = [...new Set(values.filter(value => INPUT_MODALITIES.has(value)))];
  return modalities.includes('text') ? modalities : undefined;
}

function defaultEffort(efforts) {
  if (efforts.includes('high')) return 'high';
  return efforts[0] || '';
}

function compileRow(row, id) {
  const source = sourceRow(row);
  const reasoningEfforts = [...new Set(reasoningValues(row, source).filter(effort =>
    typeof effort === 'string' && EFFORTS.has(effort)))];
  const reasoning = reasoningValue(source, reasoningEfforts);
  const effectiveEfforts = reasoning ? reasoningEfforts : [];
  const contextWindow = contextValue(row, source);
  const declaredDefault = firstString(row.defaultEffort, row.default_effort,
    source.defaultEffort, source.default_effort);
  const effectiveDefault = effectiveEfforts.includes('high')
    ? 'high'
    : effectiveEfforts.includes(declaredDefault) ? declaredDefault : defaultEffort(effectiveEfforts);
  const declaredOutput = positiveInteger(source.max_output_tokens) ?? positiveInteger(source.maxOutputTokens)
    ?? positiveInteger(row.runtime?.maxOutputSize) ?? positiveInteger(row.maxOutputSize);
  const maxOutputTokens = declaredOutput && (contextWindow === null || declaredOutput <= contextWindow)
    ? declaredOutput : null;
  const modalities = inputModalities(row, source);
  const menuName = firstString(row.menu?.displayName).replace(/\s+·\s+External$/, '');
  return {
    id,
    name: firstString(source.magpie_label, source.display_name, source.displayName,
      source.name, row.name, row.displayName, menuName, row.id, id),
    upstreamModelId: row.id,
    protocol: 'chat',
    contextWindow,
    // Only the authoritative `tool_call` flag can claim tool support.
    tools: source.tool_call === true,
    reasoning,
    ...(modalities ? { inputModalities: modalities } : {}),
    ...(effectiveEfforts.length ? { reasoningEfforts: effectiveEfforts } : {}),
    ...(effectiveDefault ? { defaultEffort: effectiveDefault } : {}),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
  };
}

/**
 * Compile selected authoritative gateway rows into the companion wire DTO.
 * Model order follows modelIds. The `kimi-magpie-*` namespace is owned by this
 * integration and does not claim KimiWork+'s reserved `kimi-k3-kwp-*` aliases.
 */
export function compileNativeMenuModels(catalog, modelIds) {
  if (!Array.isArray(modelIds) || modelIds.length > MAX_SELECTION_COUNT) {
    throw error('native_menu_model_ids_invalid');
  }
  const selected = new Set();
  for (const id of modelIds) {
    if (!isModelId(id)) throw error('native_menu_model_id_invalid');
    if (selected.has(id)) throw error('native_menu_model_id_duplicate', { modelId: id });
    selected.add(id);
  }

  const rows = new Map();
  for (const row of catalogRows(catalog)) {
    if (!isObject(row) || !isModelId(row.id)) throw error('native_menu_catalog_row_invalid');
    if (rows.has(row.id)) throw error('native_menu_catalog_duplicate', { modelId: row.id });
    rows.set(row.id, row);
  }

  const compiled = modelIds.map(upstreamModelId => {
    if (!rows.has(upstreamModelId)) {
      throw error('native_menu_model_missing', { modelId: upstreamModelId });
    }
    const digest = createHash('sha256').update(`chat\0${upstreamModelId}`).digest('hex').slice(0, 24);
    const id = NATIVE_ID_PREFIX + digest;
    return compileRow(rows.get(upstreamModelId), id);
  });
  return disambiguateNames(compiled);
}

function sourceSuffix(upstreamModelId) {
  const slash = upstreamModelId.indexOf('/');
  const prefix = slash > 0 ? upstreamModelId.slice(0, slash) : '';
  return prefix === 'group' ? '路由组' : prefix || upstreamModelId;
}

function disambiguateNames(rows) {
  const counts = new Map();
  for (const row of rows) counts.set(row.name, (counts.get(row.name) || 0) + 1);
  for (const row of rows) {
    if (counts.get(row.name) > 1) row.name = row.name + ' [' + sourceSuffix(row.upstreamModelId) + ']';
  }
  const after = new Map();
  for (const row of rows) after.set(row.name, (after.get(row.name) || 0) + 1);
  for (const row of rows) {
    if (after.get(row.name) > 1) row.name = row.name + ' (' + row.upstreamModelId + ')';
  }
  return rows;
}
