import {
  ChatToolDefinition,
  ChatToolMessage,
  GenerationCancelledException,
  GenerationFailedException,
  LLMProviderUnavailableException,
  MalformedToolCallException,
  ModelNotFoundException,
  ProviderTimeoutException,
  UnsupportedToolCallingException,
} from '@kinergy-platform/core';
import { OllamaChatToolLLMAdapter } from '../ollama-chat-tool-llm.adapter';

describe('OllamaChatToolLLMAdapter (AI-13.1.B)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  const adapter = new OllamaChatToolLLMAdapter({
    ollamaBaseUrl: 'http://127.0.0.1:11434',
    chatModel: 'qwen3:4b',
    chatTemperature: 0.2,
    chatMaxTokens: 512,
    chatContextWindow: 4096,
    generationTimeoutMs: 5000,
  });

  const sampleTools: ChatToolDefinition[] = [
    {
      name: 'find_available_slots',
      description: 'Find open appointment slots',
      parameters: {
        type: 'object',
        properties: { date: { type: 'string' } },
        required: ['date'],
      },
    },
  ];

  it('serializes system/user/assistant/tool messages and tools, returning normal text when no tool_calls are present', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        model: 'qwen3:4b',
        message: { role: 'assistant', content: 'There are 2 slots available.' },
        done: true,
        done_reason: 'stop',
        prompt_eval_count: 42,
        eval_count: 11,
        total_duration: 150_000_000,
      }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    const messages: ChatToolMessage[] = [
      { role: 'system', content: 'You are a scheduling assistant.' },
      { role: 'user', content: 'Check tomorrow' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call_1', name: 'find_available_slots', arguments: { date: '2026-12-18' } },
        ],
      },
      {
        role: 'tool',
        content: '{"slots":["10:00","11:00"]}',
        toolCallId: 'call_1',
        toolName: 'find_available_slots',
      },
    ];

    const result = await adapter.generateChatWithTools(messages, sampleTools, { temperature: 0.1 });

    expect(result).toEqual({
      content: 'There are 2 slots available.',
      toolCalls: [],
      metadata: {
        modelIdentifier: 'qwen3:4b',
        promptTokens: 42,
        completionTokens: 11,
        finishReason: 'stop',
        doneReason: 'stop',
        totalDurationMs: 150,
      },
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:11434/api/chat');
    const body = JSON.parse(String(init.body));
    expect(body.stream).toBe(false);
    expect(body.options.temperature).toBe(0.1);
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: sampleTools[0],
      },
    ]);
    expect(body.messages[2].tool_calls[0].id).toBe('call_1');
    expect(body.messages[3].tool_name).toBe('find_available_slots');
  });

  it('normalizes single and multiple tool calls while preserving IDs', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        model: 'qwen3:4b',
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'tc-explicit-1',
              function: { name: 'find_available_slots', arguments: { date: '2026-12-18' } },
            },
            {
              function: {
                name: 'get_therapist',
                arguments: '{"name":"Maria"}',
              },
            },
          ],
        },
        done: true,
      }),
    }) as unknown as typeof fetch;

    const result = await adapter.generateChatWithTools(
      [{ role: 'user', content: 'Book with Maria tomorrow' }],
      sampleTools,
    );

    expect(result.metadata.finishReason).toBe('tool_calls');
    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[0]).toEqual({
      id: 'tc-explicit-1',
      name: 'find_available_slots',
      arguments: { date: '2026-12-18' },
    });
    expect(result.toolCalls[1]?.name).toBe('get_therapist');
    expect(result.toolCalls[1]?.arguments).toEqual({ name: 'Maria' });
    expect(result.toolCalls[1]?.id).toMatch(/^call_1_/);
  });

  it('throws MalformedToolCallException on invalid JSON tool-call arguments', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ function: { name: 'find_available_slots', arguments: '{bad-json' } }],
        },
      }),
    }) as unknown as typeof fetch;

    await expect(
      adapter.generateChatWithTools([{ role: 'user', content: 'hi' }], sampleTools),
    ).rejects.toThrow(MalformedToolCallException);
  });

  it('throws UnsupportedToolCallingException when Ollama reports model does not support tools', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 400,
      text: async () => 'registry.ollama.ai/library/llama2 does not support tools',
    }) as unknown as typeof fetch;

    await expect(
      adapter.generateChatWithTools([{ role: 'user', content: 'hi' }], sampleTools),
    ).rejects.toThrow(UnsupportedToolCallingException);
  });

  it('throws ModelNotFoundException on 404 and GenerationFailedException on 500', async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 404,
      text: async () => 'model not found',
    }) as unknown as typeof fetch;

    await expect(adapter.generateChatWithTools([{ role: 'user', content: 'hi' }])).rejects.toThrow(
      ModelNotFoundException,
    );

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => 'internal error',
    }) as unknown as typeof fetch;

    await expect(adapter.generateChatWithTools([{ role: 'user', content: 'hi' }])).rejects.toThrow(
      GenerationFailedException,
    );
  });

  it('throws LLMProviderUnavailableException when Ollama is unreachable', async () => {
    global.fetch = jest
      .fn()
      .mockRejectedValue(new TypeError('fetch failed')) as unknown as typeof fetch;

    await expect(adapter.generateChatWithTools([{ role: 'user', content: 'hi' }])).rejects.toThrow(
      LLMProviderUnavailableException,
    );
  });

  it('throws ProviderTimeoutException on AbortError timeout and GenerationCancelledException on caller abort', async () => {
    const abortErr = new Error('The operation was aborted');
    abortErr.name = 'AbortError';
    global.fetch = jest.fn().mockRejectedValue(abortErr) as unknown as typeof fetch;

    await expect(adapter.generateChatWithTools([{ role: 'user', content: 'hi' }])).rejects.toThrow(
      ProviderTimeoutException,
    );

    const callerController = new AbortController();
    callerController.abort();
    await expect(
      adapter.generateChatWithTools([{ role: 'user', content: 'hi' }], undefined, {
        signal: callerController.signal,
      }),
    ).rejects.toThrow(GenerationCancelledException);
  });

  it('maps length truncation, missing optional metadata, unknown done_reason, and timeout clamping accurately (R5.6.2-R6.1 Task 4)', async () => {
    // 1. Length truncation in preferJsonSchemaFormat mode preserves finishReason='length' and doneReason='length'
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        model: 'qwen3:4b',
        message: { role: 'assistant', content: '{"partial":true}' },
        done: true,
        done_reason: 'length',
        prompt_eval_count: 100,
        eval_count: 512,
      }),
    }) as unknown as typeof fetch;

    const truncatedResult = await adapter.generateChatWithTools(
      [{ role: 'user', content: 'extract' }],
      sampleTools,
      { preferJsonSchemaFormat: true },
    );
    expect(truncatedResult.metadata.finishReason).toBe('length');
    expect(truncatedResult.metadata.doneReason).toBe('length');
    expect(truncatedResult.metadata.promptTokens).toBe(100);
    expect(truncatedResult.metadata.completionTokens).toBe(512);

    // 2. Missing optional metadata does not fail a valid response
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        message: { role: 'assistant', content: 'ok' },
      }),
    }) as unknown as typeof fetch;

    const minimalResult = await adapter.generateChatWithTools([{ role: 'user', content: 'hi' }]);
    expect(minimalResult.metadata).toEqual({
      modelIdentifier: 'qwen3:4b',
      promptTokens: 0,
      completionTokens: 0,
      finishReason: 'stop',
    });

    // 3. Unknown done_reason or done=false does not silently map to 'stop'
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        model: 'qwen3:4b',
        message: { role: 'assistant', content: 'partial' },
        done: false,
        done_reason: 'unload',
      }),
    }) as unknown as typeof fetch;

    const unknownResult = await adapter.generateChatWithTools([{ role: 'user', content: 'hi' }]);
    expect(unknownResult.metadata.finishReason).toBe('unknown');
    expect(unknownResult.metadata.doneReason).toBe('unload');

    // 4. Adapter timeout clamps to remaining budget when smaller than generationTimeoutMs (5000ms)
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        message: { role: 'assistant', content: 'ok' },
        done: true,
        done_reason: 'stop',
      }),
    }) as unknown as typeof fetch;

    await adapter.generateChatWithTools([{ role: 'user', content: 'hi' }], undefined, {
      timeoutMs: 1200,
    });
    expect(setTimeoutSpy.mock.calls.some((call) => call[1] === 1200)).toBe(true);

    setTimeoutSpy.mockClear();
    await adapter.generateChatWithTools([{ role: 'user', content: 'hi' }], undefined, {
      timeoutMs: 30_000,
    });
    expect(setTimeoutSpy.mock.calls.some((call) => call[1] === 5000)).toBe(true);
  });
});

// Explicitly opt-in live Ollama integration test (skipped in normal CI/unit runs)
const describeLive = process.env['RUN_OLLAMA_LIVE_TESTS'] === 'true' ? describe : describe.skip;

describeLive('OllamaChatToolLLMAdapter Live Integration (Opt-in)', () => {
  it('calls local Ollama /api/chat with a tool definition', async () => {
    const liveAdapter = new OllamaChatToolLLMAdapter({
      ollamaBaseUrl: process.env['AI_OLLAMA_BASE_URL'] ?? 'http://127.0.0.1:11434',
      chatModel: process.env['AI_CHAT_MODEL'] ?? 'qwen3:4b',
    });

    const result = await liveAdapter.generateChatWithTools(
      [{ role: 'user', content: 'Find available slots for 2026-12-18.' }],
      [
        {
          name: 'find_available_slots',
          description: 'Find open kinesiology slots for a given ISO date',
          parameters: {
            type: 'object',
            properties: { date: { type: 'string' } },
            required: ['date'],
          },
        },
      ],
    );

    expect(result.metadata.modelIdentifier).toBeDefined();
    expect(result.content.length > 0 || result.toolCalls.length > 0).toBe(true);
  });
});
