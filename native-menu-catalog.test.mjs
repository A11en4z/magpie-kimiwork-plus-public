import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { normalizeModels } from './catalog.mjs';
import { compileNativeMenuModels } from './native-menu-catalog.mjs';

const nativeId = id => 'kimi-magpie-'
  + createHash('sha256').update(`chat\0${id}`).digest('hex').slice(0, 24);

const rawCatalog = () => ({
  object: 'list',
  data: [
    {
      id: 'group/cursor',
      magpie_label: 'Cursor 路由组',
      context_window: 262144,
      max_output_tokens: 32768,
      tool_call: true,
      reasoning: true,
      supported_reasoning_levels: [
        { effort: 'low' },
        { effort: 'high' },
        { effort: 'future-unknown' },
      ],
      input_modalities: ['text', 'image'],
    },
    {
      id: 'opencode-go/deepseek-v4.1-flash',
      display_name: 'DeepSeek V4.1 Flash',
      context_length: 200000,
      tool_call: false,
      supports_tools: false,
      reasoning: false,
      supported_reasoning_levels: [{ effort: 'high' }],
    },
    {
      id: 'vendor/not-selected',
      name: 'Not selected',
      context_window: 64000,
      tool_call: true,
    },
  ],
});

describe('compileNativeMenuModels', () => {
  test('uses the stable Kimi Chat id convention and preserves full upstream rows', () => {
    const rows = compileNativeMenuModels(rawCatalog(), [
      'opencode-go/deepseek-v4.1-flash',
      'group/cursor',
    ]);

    expect(rows.map(row => row.id)).toEqual([
      nativeId('opencode-go/deepseek-v4.1-flash'),
      nativeId('group/cursor'),
    ]);
    for (const row of rows) expect(row.id).toMatch(/^kimi-magpie-[0-9a-f]{24}$/);
    expect(rows).toEqual([
      {
        id: nativeId('opencode-go/deepseek-v4.1-flash'),
        name: 'DeepSeek V4.1 Flash',
        upstreamModelId: 'opencode-go/deepseek-v4.1-flash',
        protocol: 'chat',
        contextWindow: 200000,
        tools: false,
        reasoning: false,
      },
      {
        id: nativeId('group/cursor'),
        name: 'Cursor 路由组',
        upstreamModelId: 'group/cursor',
        protocol: 'chat',
        contextWindow: 262144,
        tools: true,
        reasoning: true,
        inputModalities: ['text', 'image'],
        reasoningEfforts: ['low', 'high'],
        defaultEffort: 'high',
        maxOutputTokens: 32768,
      },
    ]);
  });

  test('accepts existing normalized catalog rows without using their fallback context', () => {
    const normalized = normalizeModels({ data: [{
      id: 'moonshot/kimi-k2.5-synthetic',
      display_name: 'Kimi K2.5 Synthetic',
      supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }],
      reasoning: true,
    }] });

    const [row] = compileNativeMenuModels(normalized, ['moonshot/kimi-k2.5-synthetic']);
    expect(normalized[0].runtime.maxContextSize).toBe(131072);
    expect(row).toEqual({
      id: nativeId('moonshot/kimi-k2.5-synthetic'),
      name: 'Kimi K2.5 Synthetic',
      upstreamModelId: 'moonshot/kimi-k2.5-synthetic',
      protocol: 'chat',
      contextWindow: null,
      tools: false,
      reasoning: true,
      reasoningEfforts: ['medium', 'high'],
      defaultEffort: 'high',
    });
  });

  test('only emits capability fields with explicit support evidence', () => {
    const catalog = { data: [{
      id: 'vendor/evidence-only',
      tools: false,
      tool_call: false,
      supports_tools: true,
      reasoning: false,
      supported_reasoning_levels: [{ effort: 'high' }],
      input_modalities: ['text'],
    }, {
      id: 'vendor/normalized-dynamic-tool-flag',
      runtime: { capabilities: ['dynamically_loaded_tools', 'tool_use'] },
    }] };

    expect(compileNativeMenuModels(catalog, ['vendor/evidence-only', 'vendor/normalized-dynamic-tool-flag']))
      .toEqual([
        {
          id: nativeId('vendor/evidence-only'),
          name: 'vendor/evidence-only',
          upstreamModelId: 'vendor/evidence-only',
          protocol: 'chat',
          contextWindow: null,
          tools: false,
          reasoning: false,
          inputModalities: ['text'],
        },
        {
          id: nativeId('vendor/normalized-dynamic-tool-flag'),
          name: 'vendor/normalized-dynamic-tool-flag',
          upstreamModelId: 'vendor/normalized-dynamic-tool-flag',
          protocol: 'chat',
          contextWindow: null,
          tools: false,
          reasoning: false,
        },
      ]);
  });

  test('prefers supported high effort and otherwise keeps a supported default', () => {
    const catalog = { data: [{
      id: 'vendor/default-effort',
      reasoning: true,
      reasoning_efforts: ['low', 'high'],
      default_effort: 'high',
    }, {
      id: 'vendor/high-preferred',
      reasoning: true,
      reasoning_efforts: ['low', 'high'],
      default_effort: 'low',
    }, {
      id: 'vendor/unsupported-default',
      reasoning: true,
      reasoning_efforts: ['medium'],
      default_effort: 'max',
    }] };

    const rows = compileNativeMenuModels(catalog,
      ['vendor/default-effort', 'vendor/high-preferred', 'vendor/unsupported-default']);
    expect(rows.map(row => row.defaultEffort)).toEqual(['high', 'high', 'medium']);
  });

  test('fails closed for duplicate or missing selections', () => {
    const catalog = rawCatalog();
    expect(() => compileNativeMenuModels(catalog, ['group/cursor', 'group/cursor']))
      .toThrow(expect.objectContaining({ code: 'native_menu_model_id_duplicate', modelId: 'group/cursor' }));
    expect(() => compileNativeMenuModels(catalog, ['group/missing']))
      .toThrow(expect.objectContaining({ code: 'native_menu_model_missing', modelId: 'group/missing' }));
    expect(() => compileNativeMenuModels(catalog, ['']))
      .toThrow(expect.objectContaining({ code: 'native_menu_model_id_invalid' }));
    expect(() => compileNativeMenuModels(catalog, 'group/cursor'))
      .toThrow(expect.objectContaining({ code: 'native_menu_model_ids_invalid' }));
  });

  test('rejects ambiguous catalog rows before compiling any selection', () => {
    const duplicate = { data: [
      { id: 'group/cursor', name: 'First' },
      { id: 'group/cursor', name: 'Second' },
      { id: 'group/other', name: 'Other' },
    ] };
    expect(() => compileNativeMenuModels(duplicate, ['group/other']))
      .toThrow(expect.objectContaining({ code: 'native_menu_catalog_duplicate', modelId: 'group/cursor' }));

    for (const invalid of [null, {}, { data: 'not-an-array' }, { data: [], has_more: true }]) {
      expect(() => compileNativeMenuModels(invalid, [])).toThrow(expect.objectContaining({ code: 'native_menu_catalog_invalid' }));
    }
  });

  test('an empty selection produces an empty catalog without inventing rows', () => {
    expect(compileNativeMenuModels(rawCatalog(), [])).toEqual([]);
  });
});


test('same-name models from a route group and a provider stay distinguishable', () => {
  const catalog = { data: [
    { id: 'group/deepseek', magpie_label: 'DeepSeek V4.1 Flash', context_window: 200000 },
    { id: 'opencode-go/deepseek-v4.1-flash', display_name: 'DeepSeek V4.1 Flash', context_window: 200000 },
    { id: 'vendor/unique', display_name: 'Unique Name', context_window: 64000 },
  ] };
  const names = compileNativeMenuModels(catalog,
    ['group/deepseek', 'opencode-go/deepseek-v4.1-flash', 'vendor/unique']).map(row => row.name);
  expect(names).toEqual([
    'DeepSeek V4.1 Flash [路由组]',
    'DeepSeek V4.1 Flash [opencode-go]',
    'Unique Name',
  ]);
});