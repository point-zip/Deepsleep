import { request, trimBaseUrl } from '../api/client.js'
import type { ProtocolId } from '../providers/types.js'
import { asString, at, isRecord } from '../api/protocols/json.js'

/**
 * 会话标题：与服务端无关的通用实现。
 * 用一个极短的非流式请求，把首条提问压成标题，各协议只负责发请求与取文本。
 */
const TITLE_PROMPT =
  'Summarize the user message below as a short conversation title. Reply with the title only: no quotes, no trailing punctuation, no explanation, at most 8 words. Write the title in the same language the user used.'

/** 标题里不需要的装饰：成对引号、结尾标点、换行 */
const cleanTitle = (value: string) => {
  const text = value
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0)
  if (!text) {
    return ''
  }
  return text
    .replace(/^["'“”‘’《》\s]+|["'“”‘’《》\s]+$/g, '')
    .replace(/[。.!！?？:：;；,，]+$/g, '')
    .slice(0, 60)
    .trim()
}

/** Chat Completions：非流式补全，取首条 message.content */
const openaiTitle = async (
  provider: { baseUrl: string; apiKey: string; model: string },
  question: string,
  signal?: AbortSignal
) => {
  const response = await request(`${trimBaseUrl(provider.baseUrl)}/chat/completions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${provider.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: provider.model,
      stream: false,
      max_tokens: 64,
      messages: [
        { role: 'system', content: TITLE_PROMPT },
        { role: 'user', content: question },
      ],
    }),
    signal,
  })
  const body: unknown = await response.json()
  const content = at(body, ['choices', '0', 'message', 'content'])
  return asString(content) ?? ''
}

/** Responses：非流式请求，取 output_text */
const responsesTitle = async (
  provider: { baseUrl: string; apiKey: string; model: string },
  question: string,
  signal?: AbortSignal
) => {
  const response = await request(`${trimBaseUrl(provider.baseUrl)}/responses`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${provider.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: provider.model,
      stream: false,
      instructions: TITLE_PROMPT,
      input: question,
      max_output_tokens: 64,
    }),
    signal,
  })
  const body: unknown = await response.json()
  return asString(at(body, ['output_text'])) ?? ''
}

/** Anthropic Messages：非流式，取首个 text 块 */
const anthropicTitle = async (
  provider: { baseUrl: string; apiKey: string },
  model: string,
  question: string,
  signal?: AbortSignal
) => {
  const response = await request(`${trimBaseUrl(provider.baseUrl)}/messages`, {
    method: 'POST',
    headers: {
      'x-api-key': provider.apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      max_tokens: 128,
      system: TITLE_PROMPT,
      messages: [{ role: 'user', content: question }],
    }),
    signal,
  })
  const body: unknown = await response.json()
  const content = at(body, ['content'])
  if (!Array.isArray(content)) {
    return ''
  }
  for (const block of content) {
    if (isRecord(block) && block.type === 'text') {
      return asString(block.text) ?? ''
    }
  }
  return ''
}

/** Gemini：generateContent，取候选首条 parts 文本 */
const geminiTitle = async (
  provider: { baseUrl: string; apiKey: string; model: string },
  question: string,
  signal?: AbortSignal
) => {
  const model = provider.model.replace(/^models\//, '')
  const response = await request(
    `${trimBaseUrl(provider.baseUrl)}/models/${model}:generateContent`,
    {
      method: 'POST',
      headers: { 'x-goog-api-key': provider.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: TITLE_PROMPT }] },
        contents: [{ role: 'user', parts: [{ text: question }] }],
        generationConfig: { maxOutputTokens: 128 },
      }),
      signal,
    }
  )
  const body: unknown = await response.json()
  const parts = at(body, ['candidates', '0', 'content', 'parts'])
  if (!Array.isArray(parts)) {
    return ''
  }
  return parts.map((part) => (isRecord(part) ? (asString(part.text) ?? '') : '')).join('')
}

/**
 * 生成标题。失败、超时或拿到空结果时返回空串，调用方回退到首条提问摘要。
 * 深度思考会拖慢标题请求，统一按最省的模式发。
 */
export const fetchSessionTitle = async ({
  protocol,
  provider,
  question,
  signal,
}: {
  protocol: ProtocolId
  provider: { baseUrl: string; apiKey: string; model: string }
  question: string
  signal?: AbortSignal
}): Promise<string> => {
  const text = question.replace(/\s+/g, ' ').trim().slice(0, 2000)
  if (!text) {
    return ''
  }
  let raw = ''
  if (protocol === 'openai') {
    raw = await openaiTitle(provider, text, signal)
  } else if (protocol === 'responses') {
    raw = await responsesTitle(provider, text, signal)
  } else if (protocol === 'gemini') {
    raw = await geminiTitle(provider, text, signal)
  } else {
    raw = await anthropicTitle(provider, provider.model, text, signal)
  }
  return cleanTitle(raw)
}
