/**
 * End-to-end test of the API routes over real HTTP with a fake Gemini server:
 * builds an index from a small synthetic archive, then searches, browses and asks (streaming).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { accountKey, otpDigest, setEmailSession } from './auth.ts';
import { boardStore } from './board-store.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resetAnswerCache } from './answer-cache.ts';
import { createApiServer } from './devserver.ts';
import { embedderFromEnv } from './embeddings.ts';
import { geminiConfig, normalize } from './gemini.ts';
import { buildIndex } from './indexer.ts';
import { ask, forgetBoardReads, gatherSources } from './rag.ts';
import { loadArchive, resetArchive } from './store.ts';

const DIMS = 16;
const posts = [
  { id: 'p1', url: 'https://fb/p1', author: 'Ana', date: '2026-04-01', text: 'Who is the best professor for Calculus? Thinking about MATH-UH 1012 with Dania.', comments: [{ author: 'Ben', date: '2026-04-01', text: 'Take it with Dania, she explains everything clearly and grades fairly.' }, { author: 'Cy', date: '2026-04-02', text: 'I took her class. Her exams are fair and her lectures are clear.' }, { author: 'Ana', date: '2026-04-03', text: 'bump' }], reactions: 12, commentCount: 3 },
  { id: 'p2', url: 'https://fb/p2', author: 'Dee', date: '2026-03-10', text: 'Housing question: is A2 quieter than A5? Roommate situation matters to me.', comments: [{ author: 'Eli', date: '2026-03-10', text: 'A5 is the party building, A2 is chill.' }] },
  { id: 'p3', url: 'https://fb/p3', author: 'Fay', date: '2025-11-20', text: 'Visa renewal timeline? Mine took two weeks last year.', comments: [] },
  { id: 'p4', url: 'https://fb/p4', author: 'Gus', date: '2026-05-05', text: 'Calculus with Dania or with the new professor? CS-UH 1001 also on my plate.', comments: [{ author: 'Hal', date: '2026-05-05', text: 'Dania. The new professor is fine too but moves fast.' }] },
  { id: 'p5', url: 'https://fb/p5', author: 'Ivy', date: '', text: 'Selling a mini fridge, 150 AED, pick up from A1.', comments: [] },
  { id: 'p6', url: 'https://fb/p6', author: 'Yas Island', date: '2026-01-01', text: 'Kids go free! Book now, T&Cs apply.', comments: [] },
];

/** Deterministic "embedding": a bag-of-words hash projection, good enough for search tests. */
function fakeEmbed(text: string): number[] {
  const out = new Float32Array(DIMS);
  for (const token of text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    const digest = createHash('md5').update(token).digest();
    for (let i = 0; i < DIMS; i++) out[i] = out[i]! + (digest[i]! - 128) / 128;
  }
  return Array.from(normalize(out));
}

const classes = [
  {
    term: 'Fall 2026',
    code: 'MATH-UH 1012',
    title: 'Calculus',
    description: 'Limits, derivatives and integrals.',
    sections: [
      { classNumber: '101', section: '001', component: 'Lecture', topic: '', units: '4', status: 'Open', session: 'AD', startDate: '2026-08-24', endDate: '2026-12-14', grading: '', mode: 'In-Person', location: 'Abu Dhabi', instructors: ['Dania, Rana'], meetings: [{ days: ['Mon', 'Wed'], startTime: '10:00', endTime: '11:15', room: 'Social Science C2 Room 001', startDate: '2026-08-24', endDate: '2026-12-14' }], notes: '' },
    ],
    scraped: '2026-10-02T00:00:00.000Z',
  },
  {
    term: 'Fall 2026',
    code: 'MATH-UA 121',
    title: 'Calculus I',
    description: 'Taught in New York.',
    sections: [
      { classNumber: '901', section: '001', component: 'Lecture', topic: '', units: '4', status: 'Open', session: '1', startDate: '2026-09-02', endDate: '2026-12-14', grading: '', mode: 'In-Person', location: 'Washington Square', instructors: ['Stone, Pat'], meetings: [{ days: ['Tue'], startTime: '09:30', endTime: '10:45', room: 'Silver 101', startDate: '2026-09-02', endDate: '2026-12-14' }], notes: '' },
    ],
    scraped: '2026-10-02T00:00:00.000Z',
  },
];

let fakeGemini: Server;
let api: Server;
let apiUrl = '';
let dataRoot = '';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const geminiCalls: Array<{ url: string; prompt: string; body: any }> = [];
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const getJson = async (url: string, init?: RequestInit): Promise<any> => (await fetch(url, init)).json();

beforeAll(async () => {
  fakeGemini = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const url = req.url ?? '';
    geminiCalls.push({ url, prompt: String(body.contents?.at?.(-1)?.parts?.[0]?.text ?? ''), body });
    if (req.headers['x-goog-api-key'] !== 'test-key') {
      res.statusCode = 403;
      res.end(JSON.stringify({ error: { code: 403, message: 'bad key' } }));
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (url.includes(':batchEmbedContents')) {
      const requests = body.requests as Array<{ content: { parts: Array<{ text: string }> }; outputDimensionality: number; taskType: string }>;
      expect(requests[0]!.outputDimensionality).toBe(DIMS);
      res.end(JSON.stringify({ embeddings: requests.map((r) => ({ values: fakeEmbed(r.content.parts[0]!.text) })) }));
      return;
    }
    if (url.includes(':streamGenerateContent')) {
      // The newest model has been shut down and the next is out of quota for the day: the API must walk down to 2.5 Flash.
      if (url.includes('gemini-3.5-flash:')) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: { code: 404, message: 'models/gemini-3.5-flash is not found for API version v1beta', status: 'NOT_FOUND' } }));
        return;
      }
      if (url.includes('gemini-3-flash-preview:')) {
        res.statusCode = 429;
        res.end(JSON.stringify({ error: { code: 429, message: 'You exceeded your current quota: generate_content_free_tier_requests, limit: 250 per day', status: 'RESOURCE_EXHAUSTED' } }));
        return;
      }
      res.setHeader('content-type', 'text/event-stream');
      const prompt = body.contents.at(-1).parts[0].text as string;
      if (prompt.includes('Question: take your time')) {
        // A model that writes slower than the deadline allows.
        for (let i = 0; i < 20 && !res.destroyed; i++) {
          res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: `part ${i}. ` }] } }] })}\n\n`);
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        res.end();
        return;
      }
      expect(prompt).toContain('Sources:');
      expect(body.systemInstruction.parts[0].text).toContain('Room of Requirement');
      const fourth = (prompt.match(/^\[(\d+)\]/gm) ?? []).some((label) => label === '[4]') ? '[1][4]' : '[1]';
      const pieces = ['**Dania** is the favourite', ` ${fourth}.`, `\n\n- 3 of 3 commenters recommend her ${fourth}.`, '\n\nConfidence: high – three people agree, all this year.'];
      for (const piece of pieces) res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: piece }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 } })}\n\n`);
      res.end();
      return;
    }
    if (url.includes(':generateContent')) {
      const schema = body.generationConfig?.responseSchema;
      const prompt = body.contents.at(-1).parts[0].text as string;
      let text: string;
      if (schema?.properties?.claims) {
        const supports = [...prompt.matchAll(/^\{(\d+):(\d+)\} (.*)$/gm)].filter((match) => /Clear lectures and fair exams\.|^Students like: Clear lectures$|Take it with Dania, she explains everything clearly and grades fairly\.|Dania\. The new professor is fine too but moves fast\./.test(match[3]!)).map((match) => ({ source: Number(match[1]), passage: Number(match[2]) }));
        text = JSON.stringify({ claims: [{ text: 'Dania is recommended by students.', supports }] });
      } else if (schema?.properties?.scores) {
        const count = (prompt.match(/^\[\d+\]/gm) ?? []).length;
        text = JSON.stringify({ scores: Array.from({ length: count }, (_, i) => ({ i, s: i < 2 ? 9 : 5 })) });
      } else if (schema?.properties?.questions) {
        text = JSON.stringify({ questions: ['How is her grading?', 'Which section is best?', 'What about the new professor?'] });
      } else if (schema?.properties?.daysOff) {
        text = JSON.stringify({ reply: 'I added Calculus and kept your time preferences.', wants: [{ label: 'Calculus', codes: ['MATH-UH 1012Q'] }, { label: 'an Arts Core', codes: ['CADT-UH 9999'] }], missing: [], earliest: '9:00', latest: null, daysOff: ['Fri', 'Sat'], maxPerDay: 3, noBackToBack: true, shape: 'compact', waitlisted: false, bestRated: true, prefer: ['Prof. Dania'], avoid: ['Nobody Here'] });
      } else if (schema?.properties?.verdict) {
        text = JSON.stringify({ verdict: 'ok' });
      } else if (schema?.properties?.majors) {
        text = JSON.stringify({ summary: 'Calculus section choice', topics: ['courses', 'bogus'], majors: ['Mathematics', 'Not a major'], years: ['senior'] });
      } else {
        text = 'best calculus professor Dania';
      }
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 } }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => fakeGemini.listen(0, '127.0.0.1', resolve));
  const geminiPort = (fakeGemini.address() as { port: number }).port;
  process.env.SESSION_SECRET = 'test-email-secret-at-least-thirty-two-characters';
  MEMBER.key = accountKey(MEMBER.netId);
  Object.assign(headers, verifiedHeaders(MEMBER.netId));
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.GEMINI_BASE_URL = `http://127.0.0.1:${geminiPort}/v1beta`;
  // The tests walk a fixed chain; the defaults themselves are checked in gemini.test.ts.
  process.env.GEMINI_CHAT_MODEL = 'gemini-3.5-flash';
  process.env.GEMINI_CHAT_FALLBACK_MODELS = 'gemini-3-flash-preview,gemini-2.5-flash';
  process.env.GEMINI_LITE_MODEL = 'gemini-3.1-flash-lite';
  process.env.GEMINI_LITE_FALLBACK_MODELS = 'gemini-2.5-flash-lite';
  process.env.GEMINI_EMBED_DIMENSIONS = String(DIMS);

  dataRoot = mkdtempSync(path.join(tmpdir(), 'ror-test-'));
  process.env.ROR_DATA_ROOT = dataRoot;
  const dataDir = path.join(dataRoot, 'data');
  require('node:fs').mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(dataDir, 'posts.jsonl'), posts.map((post) => JSON.stringify(post)).join('\n') + '\n');
  writeFileSync(path.join(dataDir, 'classes.jsonl'), classes.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const embedder = embedderFromEnv()!;
  expect(embedder.provider).toBe('gemini');
  const result = await buildIndex({ postsFile: path.join(dataDir, 'posts.jsonl'), outDir: path.join(dataDir, 'index'), embedder, batchSize: 2, concurrency: 2 });
  expect(result.meta.posts).toBe(4); // the sponsored post and the fridge listing are dropped
  expect(result.meta.provider).toBe('gemini');
  expect(result.embedded).toBeGreaterThan(0);

  // A second build reuses the cache and embeds nothing.
  const again = await buildIndex({ postsFile: path.join(dataDir, 'posts.jsonl'), outDir: path.join(dataDir, 'index'), embedder });
  expect(again.embedded).toBe(0);
  expect(again.reused).toBe(result.meta.chunks);

  resetArchive();
  api = createApiServer({ root: process.cwd(), distDir: path.join(dataRoot, 'no-dist') });
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  apiUrl = `http://127.0.0.1:${(api.address() as { port: number }).port}`;
  // Answers, plan reading and contacts are for students who signed up: the tests ask as one.
  const signup = await fetch(`${apiUrl}/api/board`, { method: 'POST', headers, body: JSON.stringify({ op: 'profile', netId: MEMBER.netId, key: MEMBER.key, name: 'Test Member', major: 'Mathematics', classOf: 2027 }) });
  expect(signup.status).toBe(200);
});

afterAll(async () => {
  api?.closeAllConnections();
  fakeGemini?.closeAllConnections();
  await new Promise((resolve) => api?.close(resolve));
  await new Promise((resolve) => fakeGemini?.close(resolve));
  rmSync(dataRoot, { recursive: true, force: true });
});

const MEMBER = { netId: 'tst1234', key: '' };
const headers: Record<string, string> = { 'content-type': 'application/json' };
function verifiedHeaders(netId: string): Record<string, string> {
  let cookies: string[] = [];
  const response = { getHeader: () => undefined, setHeader: (_name: string, value: string[]) => { cookies = value; } } as unknown as ServerResponse;
  const key = setEmailSession({ headers: {} } as IncomingMessage, response, netId);
  return { 'content-type': 'application/json', cookie: cookies.map((cookie) => cookie.split(';')[0]).join('; '), 'x-ror-netid': netId, 'x-ror-key': key };
}

describe('api', () => {
  // Each test asks afresh; the cache has its own test.
  beforeEach(() => {
    process.env.ROR_ANSWER_CACHE = '0';
    resetAnswerCache();
    forgetBoardReads();
  });

  it('reports health, including which embedding provider the index needs', async () => {
    const health = await getJson(`${apiUrl}/api/health`);
    expect(health.ok).toBe(true);
    expect(health.archive).toEqual({ posts: 4, newestPost: expect.any(String) });
    expect(health.embeddings).toEqual({ semanticSearch: true });
    expect(health.gemini).toEqual({ configured: true });
    expect(health.answers).toEqual({ available: true });
    // The model chain and index details are for administrators only.
    expect(health).not.toHaveProperty('accessCode');
    expect(health).not.toHaveProperty('reranker');
  });

  it('serves the archive to students who signed up, and to nobody else', async () => {
    for (const path of ['/api/search?q=calculus', '/api/post?id=p1']) {
      expect((await fetch(`${apiUrl}${path}`, { headers })).status, path).toBe(200);
      expect((await fetch(`${apiUrl}${path}`)).status, path).toBe(401);
    }
    const ask = await fetch(`${apiUrl}/api/ask`, { method: 'POST', headers, body: JSON.stringify({ question: 'calculus professor', stream: false }) });
    expect(ask.status).toBe(200);
  });

  it('searches with hybrid retrieval and filters', async () => {
    const result = await getJson(`${apiUrl}/api/search?q=calculus+professor`, { headers });
    expect(result.dense).toBe(true);
    expect(result.results.slice(0, 2).map((r: { id: string }) => r.id).sort()).toEqual(['p1', 'p4']);
    expect(result.results[0].snippet.toLowerCase()).toContain('calculus');

    const housing = await getJson(`${apiUrl}/api/search?topic=housing`, { headers });
    const housingIds = housing.results.map((r: { id: string }) => r.id);
    expect(housingIds).toContain('p2');
    expect(housingIds).not.toContain('p1');

    const dated = await getJson(`${apiUrl}/api/search?from=2026-04&sort=oldest`, { headers });
    expect(dated.results.map((r: { id: string }) => r.id)).toEqual(['p1', 'p4']);

    const bad = await fetch(`${apiUrl}/api/search?q=x`, { headers });
    expect(bad.status).toBe(400);
  });

  it('returns a post with comments and related posts', async () => {
    const result = await getJson(`${apiUrl}/api/post?id=p1`, { headers });
    expect(result.post.comments).toHaveLength(2); // the "bump" is gone
    expect(result.post.commentCount).toBe(2);
    expect(result.post.facebookCommentCount).toBe(3);
    expect(result.post.scrapedCommentCount).toBe(3);
    expect(result.post.courses).toEqual(['MATH-UH 1012']);
    expect(result.related.map((r: { id: string }) => r.id)).toContain('p4');
    expect((await fetch(`${apiUrl}/api/post?id=nope`, { headers })).status).toBe(404);
  });

  it('answers with streaming events', async () => {
    const response = await fetch(`${apiUrl}/api/ask`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ question: 'Who is the best calculus professor?', history: [{ role: 'user', content: 'hi' }, { role: 'model', content: 'hello' }] }),
    });
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const raw = await response.text();
    const events = raw
      .split('\n\n')
      .filter(Boolean)
      .map((block) => {
        const [eventLine, dataLine] = block.split('\n');
        return { event: eventLine!.replace('event: ', ''), data: JSON.parse(dataLine!.replace('data: ', '')) };
      });
    const names = events.map((e) => e.event);
    expect(names[0]).toBe('status');
    expect(names).toContain('sources');
    expect(names).not.toContain('followups');
    expect(names.at(-1)).toBe('done');
    const sources = events.find((e) => e.event === 'sources')!.data.sources;
    expect(sources[0].n).toBe(1);
    expect(sources.map((s: { postId: string }) => s.postId)).toContain('p1');
    const answer = events.filter((e) => e.event === 'delta').map((e) => e.data.text).join('');
    expect(answer).toContain('Dania');
    expect(events.at(-1)!.data.confidence.level).toBe('medium');
    // 3.5 Flash is gone (404) and 3 Flash is out of quota (429), so the answer came from 2.5 Flash.
    expect(events.at(-1)!.data.model).toBe('gemini-2.5-flash');
    expect(events.at(-1)!.data.truncated).toBe(false);
    expect(geminiCalls.some((call) => call.url.includes('gemini-3.5-flash:streamGenerateContent'))).toBe(true);
    expect(geminiCalls.some((call) => call.url.includes('gemini-3-flash-preview:streamGenerateContent'))).toBe(true);
    // Thinking is capped so it cannot eat the answer's token budget, and utility calls do not think at all where they can.
    const answerCall = geminiCalls.find((call) => call.url.includes('gemini-2.5-flash:streamGenerateContent'))!;
    expect(answerCall.body.generationConfig).toMatchObject({ maxOutputTokens: 8192, thinkingConfig: { thinkingBudget: 1024 } });
    const utilityCall = geminiCalls.find((call) => call.url.includes(':generateContent') && !call.body.generationConfig?.responseSchema?.properties?.claims)!;
    expect(utilityCall.url).toContain('gemini-3.1-flash-lite:generateContent');
    expect(utilityCall.body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' });
    // The follow-up rewrite saw the conversation, and the answer was generated by streaming.
    expect(geminiCalls.some((call) => call.url.includes(':generateContent') && call.prompt.includes('Latest message:'))).toBe(true);
    expect(geminiCalls.some((call) => call.url.includes(':streamGenerateContent'))).toBe(true);
  });

  it('answers as plain JSON when streaming is off', async () => {
    const result = await getJson(`${apiUrl}/api/ask`, { method: 'POST', headers, body: JSON.stringify({ question: 'calculus professor', stream: false }) });
    expect(result.answer).toContain('Dania');
    expect(result.answer).not.toMatch(/confidence:/i);
    expect(result.confidence.level).toBe('medium');
    expect(result.model).toBe('gemini-2.5-flash');
    expect(result.sources.length).toBeGreaterThan(0);
    expect(result.retrieval.reranked).toBe(false);
    // Models that failed are skipped for a while rather than tried on every question.
    const answers = geminiCalls.filter((call) => call.url.includes(':streamGenerateContent'));
    expect(answers.at(-1)!.url).toContain('gemini-2.5-flash:');
    expect(answers.filter((call) => call.url.includes('gemini-3.5-flash:'))).toHaveLength(1);
  });

  it('cites the Albert schedule for a course the question names', async () => {
    const result = await getJson(`${apiUrl}/api/ask`, { method: 'POST', headers, body: JSON.stringify({ question: 'Who teaches MATH-UH 1012 this term?', stream: false }) });
    const schedule = result.sources.find((source: { kind: string }) => source.kind === 'schedule');
    expect(schedule).toMatchObject({ postId: 'MATH-UH 1012', title: 'MATH-UH 1012 Calculus' });
    const prompt = geminiCalls.filter((call) => call.url.includes(':streamGenerateContent')).at(-1)!.prompt;
    expect(prompt).toContain('Albert class schedule: MATH-UH 1012 Calculus (4 credits)');
    expect(prompt).toContain('Lecture 001: Mon/Wed 10:00–11:15, Social Science C2 Room 001 · Rana Dania · open');
  });

  it('ends a slow draft at the deadline, keeping what was streamed and saying it stopped early', async () => {
    const archive = await loadArchive();
    const started = Date.now();
    let streamed = '';
    const result = await ask(archive, geminiConfig()!, { question: 'take your time: best calculus professor?', stream: true }, { delta: (text) => { streamed += text; } }, undefined, { catalog: null, reranker: null, deadline: Date.now() + 1_500 });
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(streamed).toMatch(/^part 0\. /);
    expect(result.truncated).toBe(true);
    expect(result.confidence?.level).toBe('low');
  });

  it('orders threads by the cross-encoder when there is one', async () => {
    const archive = await loadArchive();
    const reranker = { name: 'fake', rerank: async (_query: string, documents: string[]) => documents.map((doc) => (doc.includes('new professor') ? 0.9 : doc.includes('Dania') ? 0.7 : 0.05)) };
    const gathered = await gatherSources(archive, 'calculus professor', 'calculus professor', { cfg: geminiConfig()!, reranker, catalog: null, board: null });
    expect(gathered.reranked).toBe(true);
    expect(gathered.cards.map((source) => source.postId).slice(0, 2)).toEqual(['p4', 'p1']);
    const result = await ask(archive, geminiConfig()!, { question: 'calculus professor', stream: false }, {}, undefined, { reranker, catalog: null });
    expect(result.sources.map((source) => source.postId)).toEqual(['p4', 'p1']);
  });

  it('keeps contacts out of the lists and hands them out one post at a time', async () => {
    const post = (body: Record<string, unknown>) => getJson(`${apiUrl}/api/board`, { method: 'POST', headers: verifiedHeaders('abc1234'), body: JSON.stringify(body) });
    await post({ op: 'profile', netId: 'abc1234', key: 'key-12345678', name: 'Sara Ali', major: 'Computer Science', classOf: 2027 });
    const { listing } = await post({ op: 'listing', netId: 'abc1234', key: 'key-12345678', kind: 'sell', title: 'Mini fridge', price: 150, contactKind: 'instagram', contact: '@sara' });
    const { offer } = await post({ op: 'offer', netId: 'abc1234', key: 'key-12345678', currency: 'campus', side: 'sell', amount: 360, rate: 0.5, contactKind: 'instagram', contact: '@sara' });
    const listings = await getJson(`${apiUrl}/api/board?op=listings`);
    const offers = await getJson(`${apiUrl}/api/board?op=offers`);
    expect(JSON.stringify([listings, offers])).not.toContain('@sara');
    expect(offers.markets.campus).toMatchObject({ open: 1, bestAsk: 0.5 });
    expect(await getJson(`${apiUrl}/api/board?op=contact&type=listing&id=${listing.id}`, { headers })).toEqual({ contactKind: 'instagram', contact: '@sara' });
    expect(await getJson(`${apiUrl}/api/board?op=contact&type=offer&id=${offer.id}`, { headers })).toEqual({ contactKind: 'instagram', contact: '@sara' });
    expect((await fetch(`${apiUrl}/api/board?op=contact&type=offer&id=nope`, { headers })).status).toBe(404);
    expect((await fetch(`${apiUrl}/api/board?op=contact&type=user&id=${offer.id}`, { headers })).status).toBe(400);
    // Someone who has not signed up gets no contacts at all.
    expect((await fetch(`${apiUrl}/api/board?op=contact&type=listing&id=${listing.id}`)).status).toBe(401);
  });

  it('consumes email codes once and grants admin access only to a verified allowlisted NetID', async () => {
    const store = boardStore()!;
    await store.reserveOtp(MEMBER.netId, otpDigest(MEMBER.netId, '123456'));
    const verify = (code: string) => fetch(`${apiUrl}/api/board`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'auth_verify', email: `${MEMBER.netId}@nyu.edu`, code }) });
    expect((await verify('654321')).status).toBe(400);
    const success = await verify('123456');
    expect(success.status).toBe(200);
    expect(success.headers.get('set-cookie')).toContain('HttpOnly');
    expect(((await success.json()) as { profile: { netId: string } }).profile.netId).toBe(MEMBER.netId);
    expect((await verify('123456')).status).toBe(400);
    process.env.ROR_ADMIN_NETIDS = MEMBER.netId;
    expect((await getJson(`${apiUrl}/api/admin?op=me`, { headers })).admin).toBe(true);
    expect((await getJson(`${apiUrl}/api/admin?op=me`, { headers: { 'x-ror-netid': MEMBER.netId, 'x-ror-key': MEMBER.key } })).admin).toBe(false);
    process.env.ROR_ADMIN_NETIDS = '';
    expect((await getJson(`${apiUrl}/api/admin?op=me`, { headers })).admin).toBe(false);
  });

  it('lets anyone with the access code in under their NetID, but never as an administrator', async () => {
    const enter = (netId: string, code: string) => fetch(`${apiUrl}/api/board`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'auth_code', netId, code }) });
    delete process.env.ROR_ACCESS_CODE;
    expect((await enter('cod1234', 'letmein')).status).toBe(503);
    process.env.ROR_ACCESS_CODE = 'Falcon-Tide-42';
    expect((await enter('cod1234', 'wrong-code')).status).toBe(400);
    const success = await enter('cod1234', ' falcon-tide-42 ');
    expect(success.status).toBe(200);
    const cookie = success.headers.get('set-cookie')!.split(';')[0]!;
    expect(((await success.json()) as { netId: string }).netId).toBe('cod1234');
    expect((await getJson(`${apiUrl}/api/board?op=auth_me`, { headers: { cookie } })).netId).toBe('cod1234');
    process.env.ROR_ADMIN_NETIDS = 'cod1234';
    expect((await getJson(`${apiUrl}/api/admin?op=me`, { headers: { cookie } })).admin).toBe(false);
    expect((await enter('cod1234', 'falcon-tide-42')).status).toBe(403);
    process.env.ROR_ADMIN_NETIDS = '';
    delete process.env.ROR_ACCESS_CODE;
  });

  it('uses the verified account on multiple devices and rejects impersonation', async () => {
    const victim = verifiedHeaders('vic1234');
    const post = (body: Record<string, unknown>, credentials = victim) => fetch(`${apiUrl}/api/board`, { method: 'POST', headers: credentials, body: JSON.stringify(body) });
    expect((await post({ op: 'profile', netId: 'vic1234', name: 'Vic Tim', major: 'Economics', classOf: 2027 })).status).toBe(200);
    expect((await post({ op: 'profile', netId: 'vic1234', name: 'Mallory', major: 'Economics', classOf: 2027 }, headers)).status).toBe(403);
    const laptop = verifiedHeaders('vic1234');
    expect((await post({ op: 'profile', netId: 'vic1234', name: 'Vic Tim', major: 'Economics', classOf: 2028 }, laptop)).status).toBe(200);
    const profile = await getJson(`${apiUrl}/api/board?op=auth_me`, { headers: laptop });
    expect(profile.profile.classOf).toBe(2028);
    expect((await post({ op: 'delete_profile', netId: 'vic1234' }, headers)).status).toBe(403);
    expect((await post({ op: 'delete_profile', netId: 'vic1234' }, laptop)).status).toBe(200);
    expect((await post({ op: 'profile', netId: 'vic1234', name: 'Vic Tim', major: 'Economics', classOf: 2028 }, victim)).status).toBe(200);
  });

  it('requires a verified session rather than claimed identity headers', async () => {
    const question = JSON.stringify({ question: 'calculus professor', stream: false });
    const anonymous = await fetch(`${apiUrl}/api/ask`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: question });
    expect(anonymous.status).toBe(401);
    expect(((await anonymous.json()) as { error: string }).error).toBe('signup_required');
    const impostor = await fetch(`${apiUrl}/api/ask`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ror-netid': MEMBER.netId, 'x-ror-key': MEMBER.key }, body: question });
    expect(impostor.status).toBe(401);
    expect((await fetch(`${apiUrl}/api/ask`, { method: 'POST', headers, body: question })).status).toBe(200);
  });

  it('emails feedback to the admins from a verified student', async () => {
    const originalFetch = globalThis.fetch;
    const previous = {
      RESEND_API_KEY: process.env.RESEND_API_KEY,
      RESEND_FROM: process.env.RESEND_FROM,
      ROR_ADMIN_NETIDS: process.env.ROR_ADMIN_NETIDS,
    };
    process.env.RESEND_API_KEY = 'test-resend-key';
    process.env.RESEND_FROM = 'nyuad.life <login@nyuad.life>';
    process.env.ROR_ADMIN_NETIDS = 'adm1234';
    const sent: Array<Record<string, unknown>> = [];
    globalThis.fetch = async (input, init) => {
      if (String(input) === 'https://api.resend.com/emails') {
        sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ id: 'email-1' }), { status: 200 });
      }
      return originalFetch(input, init);
    };
    try {
      const post = (message: string, credentials = headers) => fetch(`${apiUrl}/api/feedback`, { method: 'POST', headers: credentials, body: JSON.stringify({ message, page: '/courses' }) });
      expect((await post('Please fix the timetable', { 'content-type': 'application/json' })).status).toBe(401);
      expect((await post('   ')).status).toBe(400);
      expect((await post('x'.repeat(2001))).status).toBe(400);
      expect((await post('Please fix the timetable')).status).toBe(200);
      expect(sent[0]).toMatchObject({ to: ['adm1234@nyu.edu'], subject: 'nyuad.life: student feedback' });
      expect(String(sent[0]?.text)).toContain('From: tst1234@nyu.edu\nPage: /courses\n\nPlease fix the timetable');
    } finally {
      globalThis.fetch = originalFetch;
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it('keeps reported answers for admins without requiring or storing a student identity', async () => {
    const report = await fetch(`${apiUrl}/api/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'ask-report', question: 'Who teaches MVC?', answer: 'The wrong professor.', message: 'The Fall section is wrong.', sources: ['https://example.com/source'] }) });
    expect(report.status).toBe(200);
    expect((await fetch(`${apiUrl}/api/admin?op=ask-reports`)).status).toBe(403);
    process.env.ROR_ADMIN_NETIDS = MEMBER.netId;
    try {
      const result = await getJson(`${apiUrl}/api/admin?op=ask-reports`, { headers });
      expect(result.reports[0]).toMatchObject({ question: 'Who teaches MVC?', answer: 'The wrong professor.', reason: 'The Fall section is wrong.', sources: ['https://example.com/source'] });
      expect(JSON.stringify(result.reports[0])).not.toContain(MEMBER.netId);
      const id = result.reports[0].id;
      const change = (body: unknown) => fetch(`${apiUrl}/api/admin`, { method: 'POST', headers, body: JSON.stringify(body) });
      expect((await change({ op: 'resolve-report', id: 'models:usage:other', resolved: true })).status).toBe(400);
      expect((await change({ op: 'resolve-report', id, resolved: true })).status).toBe(200);
      const resolved = await getJson(`${apiUrl}/api/admin?op=ask-reports`, { headers });
      expect(resolved.reports[0].resolvedAt).toBeTruthy();
      expect(resolved.reports[0].createdAt).toBe(result.reports[0].createdAt);
      expect((await change({ op: 'resolve-report', id, resolved: false })).status).toBe(200);
      expect((await getJson(`${apiUrl}/api/admin?op=ask-reports`, { headers })).reports[0].resolvedAt).toBeNull();
      expect((await fetch(`${apiUrl}/api/admin?op=data`)).status).toBe(403);
      const data = await getJson(`${apiUrl}/api/admin?op=data`, { headers });
      expect(data.sources).toHaveLength(3);
      expect(data.terms.some((term: { name: string }) => term.name === 'Fall 2026')).toBe(true);

    } finally {
      process.env.ROR_ADMIN_NETIDS = '';
    }
  });

  it('publishes anonymous course reviews with a professor while keeping the account private', async () => {
    const body = { op: 'review', code: 'MATH-UH 1012', rating: 4, difficulty: null, workload: null, text: 'Clear lectures and fair exams.', term: 'Fall 2026', professor: 'Rana Dania', anonymous: true };
    const written = await getJson(`${apiUrl}/api/board`, { method: 'POST', headers, body: JSON.stringify(body) });
    expect(written.review).toMatchObject({ authorName: 'Anonymous', authorMajor: '', professor: 'Rana Dania', text: body.text, mine: true });
    // The course's score takes the review in at once; its words wait for the review job, and a professor gets no score.
    expect(written.course).toMatchObject({ score: 3.7, basis: 1, verdict: '' });
    expect(written.profs['Rana Dania']).toMatchObject({ basis: 1, verdict: '' });
    expect(written.profs['Rana Dania']).not.toHaveProperty('score');
    // Rated again, with the professor rated apart from the course: each digest moves with its own stars.
    const again = await getJson(`${apiUrl}/api/board`, { method: 'POST', headers, body: JSON.stringify({ ...body, rating: 2, profRating: 5 }) });
    expect(again.review).toMatchObject({ rating: 2, profRating: 5, professor: 'Rana Dania', courseRated: true });
    expect(again.course).toMatchObject({ score: 2.3, basis: 1 });
    expect(again.profs['Rana Dania']).toMatchObject({ basis: 1 });
    const page = await getJson(`${apiUrl}/api/courses?code=MATH-UH%201012&view=1`);
    expect(page).toMatchObject({ code: 'MATH-UH 1012', rating: { score: 2.3, professors: [{ name: 'Rana Dania', count: 1 }] }, professors: [expect.objectContaining({ name: 'Rana Dania', basis: 1, here: { count: 1 }, teachingNow: true })] });
    expect(page.professors[0]).not.toHaveProperty('score');
    const prof = await getJson(`${apiUrl}/api/courses?prof=Rana%20Dania`);
    expect(prof).toMatchObject({ name: 'Rana Dania', rating: { basis: 1 }, courses: [expect.objectContaining({ code: 'MATH-UH 1012', teachingNow: true, score: 2.3, here: { count: 1 } })] });
    expect(prof.rating).not.toHaveProperty('score');
    const theirs = await getJson(`${apiUrl}/api/board?op=prof_reviews&name=Rana%20Dania`);
    expect(theirs.reviews).toEqual([expect.objectContaining({ code: 'MATH-UH 1012', profRating: 5 })]);
    const mine = await getJson(`${apiUrl}/api/board?op=my_reviews`, { headers });
    expect(mine).toEqual({ reviews: [{ code: 'MATH-UH 1012', term: 'Fall 2026', professor: 'Rana Dania' }], prompted: [], off: false });
    await getJson(`${apiUrl}/api/board`, { method: 'POST', headers, body: JSON.stringify(body) });
    const publicView = await getJson(`${apiUrl}/api/board?op=reviews&code=MATH-UH%201012`);
    expect(publicView.reviews[0]).toMatchObject({ authorName: 'Anonymous', professor: 'Rana Dania', text: body.text, mine: false });
    expect(JSON.stringify(publicView)).not.toContain(MEMBER.netId);
    const answer = await getJson(`${apiUrl}/api/ask`, { method: 'POST', headers, body: JSON.stringify({ question: 'What do students say in reviews of MATH-UH 1012?', stream: false }) });
    expect(answer.sources).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'review', author: 'Anonymous', postId: 'MATH-UH 1012' })]));
  });

  it('reviews a professor in words, without stars, and keeps Reviews to Abu Dhabi courses', async () => {
    const post = (body: Record<string, unknown>) => fetch(`${apiUrl}/api/board`, { method: 'POST', headers, body: JSON.stringify(body) });
    const words = { op: 'review', code: 'MATH-UH 1012', rating: null, profRating: null, difficulty: 2, workload: null, text: 'Weekly quizzes, a fair curve and long office hours.', term: 'Fall 2026', professor: 'Rana Dania', anonymous: true };
    const written = await getJson(`${apiUrl}/api/board`, { method: 'POST', headers, body: JSON.stringify(words) });
    expect(written.review).toMatchObject({ professor: 'Rana Dania', courseRated: false, profRating: null, text: words.text });
    expect(written.profs['Rana Dania']).toMatchObject({ basis: 1 });
    expect((await post({ ...words, professor: '' })).status).toBe(400);
    expect((await post({ ...words, text: '' })).status).toBe(400);
    expect((await post({ ...words, code: 'MATH-UA 121', professor: 'Pat Stone' })).status).toBe(400);
    const list = await getJson(`${apiUrl}/api/courses?all=3`);
    expect(list.courses.map((course: { code: string }) => course.code)).toEqual(['MATH-UH 1012']);
    expect((await fetch(`${apiUrl}/api/courses?code=MATH-UA%20121&view=1`)).status).toBe(404);
    expect((await fetch(`${apiUrl}/api/courses?prof=Pat%20Stone`)).status).toBe(404);
    expect((await fetch(`${apiUrl}/api/courses?code=MATH-UA%20121`)).status).toBe(200);
    // Rating the course as well puts the review back among the course's ratings.
    expect((await getJson(`${apiUrl}/api/board`, { method: 'POST', headers, body: JSON.stringify({ ...words, rating: 4 }) })).review).toMatchObject({ courseRated: true, rating: 4 });
  });

  it('refuses posts from another site, and from the asker to their own question', async () => {
    const crossSite = await fetch(`${apiUrl}/api/board`, { method: 'POST', headers: { ...headers, origin: 'https://evil.example' }, body: JSON.stringify({ op: 'ask', key: MEMBER.key, text: 'Which dining hall is open late on Fridays?' }) });
    expect(crossSite.status).toBe(403);
    const post = (body: Record<string, unknown>) => getJson(`${apiUrl}/api/board`, { method: 'POST', headers, body: JSON.stringify(body) });
    const { question } = await post({ op: 'ask', key: MEMBER.key, text: 'Which dining hall is open late on Fridays?' });
    const own = await post({ op: 'answer', netId: MEMBER.netId, key: MEMBER.key, questionId: question.id, text: 'D2, I think' });
    expect(own.error).toBe('own_question');
    const helperPost = (body: Record<string, unknown>) => getJson(`${apiUrl}/api/board`, { method: 'POST', headers: verifiedHeaders('hlp1234'), body: JSON.stringify(body) });
    await helperPost({ op: 'profile', netId: 'hlp1234', key: 'helper-key-1', name: 'Helen Helper', major: 'Physics', classOf: 2027 });
    expect((await helperPost({ op: 'answer', netId: 'hlp1234', key: 'helper-key-1', questionId: question.id, text: 'D2 until midnight' })).answer).toBeTruthy();
    expect((await helperPost({ op: 'answer', netId: 'hlp1234', key: 'helper-key-1', questionId: question.id, text: 'Also the Marketplace' })).error).toBe('already_answered');
    const mine = await getJson(`${apiUrl}/api/board?op=mine`, { headers });
    const entry = mine.questions.find((item: { id: string }) => item.id === question.id);
    expect(entry).toMatchObject({ answers: [expect.objectContaining({ text: 'D2 until midnight' })] });
    expect(JSON.stringify(mine)).not.toContain('askerKey');
  });

  it('screens what students post', async () => {
    const sellerHeaders = verifiedHeaders('sel1234');
    const post = (body: Record<string, unknown>) => fetch(`${apiUrl}/api/board`, { method: 'POST', headers: sellerHeaders, body: JSON.stringify(body) });
    await post({ op: 'profile', netId: 'sel1234', key: 'seller-key-1', name: 'Sam Seller', major: 'Economics', classOf: 2027 });
    const blocked = await post({ op: 'listing', netId: 'sel1234', key: 'seller-key-1', kind: 'sell', title: 'Selling vapes', body: 'elf bars, dm me', price: 40, contactKind: 'instagram', contact: '@sam' });
    expect(blocked.status).toBe(422);
    expect(((await blocked.json()) as { error: string }).error).toBe('blocked_prohibited');
    const crisis = await post({ op: 'ask', key: 'asker-key-1', text: 'I want to kill myself and I do not know who to talk to' });
    expect(((await crisis.json()) as { message: string }).message).toContain('Wellness Exchange');
  });

  it('serves the course search and spends nothing on codes that are not courses', async () => {
    const terms = await getJson(`${apiUrl}/api/courses`);
    expect(terms.terms.map((term: { name: string }) => term.name)).toEqual(['Fall 2026']);
    const abuDhabiTerms = await getJson(`${apiUrl}/api/courses?school=Abu%20Dhabi`);
    expect(abuDhabiTerms.terms).toEqual([expect.objectContaining({ name: 'Fall 2026', courses: 1 })]);
    expect((await fetch(`${apiUrl}/api/courses?school=NYU%20Paris%20(Global)`)).status).toBe(400);
    const list = await getJson(`${apiUrl}/api/courses?term=Fall%202026`);
    expect(list.courses.map((row: { code: string }) => row.code)).toEqual(['MATH-UA 121', 'MATH-UH 1012']);
    const detail = await getJson(`${apiUrl}/api/courses?code=MATH-UH%201012`);
    expect(detail).toMatchObject({ code: 'MATH-UH 1012', title: 'Calculus', credits: '4' });
    expect(detail).toMatchObject({ currentTerm: 'Fall 2026', instructors: expect.any(Array) });
    expect(detail).not.toHaveProperty('offerings');
    const all = await getJson(`${apiUrl}/api/courses?all=1`);
    expect(all.courses).toEqual([expect.objectContaining({ code: 'MATH-UH 1012', title: 'Calculus', core: false })]);
    const calls = geminiCalls.length;
    for (const suffix of ['', '&rating=1']) expect((await fetch(`${apiUrl}/api/courses?code=ZZ-UH%209999${suffix}`)).status).toBe(404);
    // The course is rated only from the review written here; opening it never writes anything.
    expect((await getJson(`${apiUrl}/api/courses?code=MATH-UH%201012&rating=1`)).rating).toMatchObject({ basis: 1 });
    expect(geminiCalls.length).toBe(calls);
  });

  it('serves course and professor ratings from the review digests without a model call', async () => {
    const store = boardStore()!;
    const digest = (entity: string, name: string, kind: 'course' | 'prof', breakdown: Array<{ entity: string; name: string }>) => ({
      entity, kind, name, positive: 5, negative: 1, neutral: 1, score: 4.2, difficulty: 3.4, workload: null, verdict: 'Students like it.', likes: ['Clear lectures'], warnings: ['A hard final'],
      breakdown: breakdown.map((part) => ({ ...part, positive: 4, negative: 0, neutral: 1, score: 4.5 })), firstDate: '2023-02-01', lastDate: '2026-04-02', recent: 3, weight: 4.1,
      sources: [{ url: 'https://fb/p1', date: '2026-04-01', excerpt: 'Dania explains clearly.' }], postIds: ['p1', 'p1/c/a'], reviewKeys: [], updatedAt: '2026-10-17T00:00:00.000Z',
    });
    await store.putDigest(digest('course:MATH-UH 1012', 'MATH-UH 1012', 'course', [{ entity: 'prof:rana dania', name: 'Rana Dania' }]));
    await store.putDigest(digest('prof:rana dania', 'Rana Dania', 'prof', [{ entity: 'course:MATH-UH 1012', name: 'MATH-UH 1012' }]));
    const calls = geminiCalls.length;
    {
      const code = 'MATH-UH%201012';
      const { rating } = await getJson(`${apiUrl}/api/courses?code=${code}&rating=1`);
      expect(rating).toMatchObject({ score: 4.2, difficulty: 3, workload: null, verdict: 'Students like it.', pros: ['Clear lectures'], cons: ['A hard final'], basis: 7, confidence: 'high', counts: { positive: 5, negative: 1, neutral: 1 }, from: '2023-02-01', to: '2026-04-02' });
      // How many ratings it got with each professor, never a professor's score; and no quoted posts.
      expect(rating.professors).toEqual([{ name: 'Rana Dania', count: 5 }]);
      expect(rating).not.toHaveProperty('sources');
      expect(rating).not.toHaveProperty('postIds');
    }
    const { rating: prof } = await getJson(`${apiUrl}/api/courses?prof=Rana%20Dania`);
    expect(prof).toEqual({ basis: 7, verdict: 'Students like it.', confidence: 'high', difficulty: 3, workload: null, likes: ['Clear lectures'], warnings: ['A hard final'], courses: [{ code: 'MATH-UH 1012', count: 5 }], from: '2023-02-01', to: '2026-04-02' });
    const scores = await getJson(`${apiUrl}/api/courses?ratings=1`);
    expect(scores.courses['MATH-UH 1012']).toEqual({ score: 4.2, basis: 7, difficulty: 3, workload: null, verdict: 'Students like it.' });
    expect(scores.profs['Rana Dania']).toEqual({ rank: 4.2, basis: 7, verdict: 'Students like it.' });
    expect(geminiCalls.length).toBe(calls);
  });

  it('answers a course question from its review digest, shown as the answer\'s own knowledge with a link to its page', async () => {
    const result = await getJson(`${apiUrl}/api/ask`, { method: 'POST', headers, body: JSON.stringify({ question: 'Is MATH-UH 1012 a good class?', stream: false }) });
    const prompt = geminiCalls.filter((call) => call.url.includes(':streamGenerateContent')).at(-1)!.prompt;
    expect(prompt).toMatch(/^\[1\] What NYUAD students say about MATH-UH 1012 Calculus, from 7 student ratings in the group and on this site, Feb 2023 to Apr 2026 \(3 in the last two years\)\.$/m);
    expect(prompt).toContain('Taught by Rana Dania: 5 ratings.');
    expect(result.sources.map((source: { kind: string }) => source.kind)).not.toContain('digest');
    expect(result.answer).not.toMatch(/\[1\]/);
    expect(result.answer).toContain('[Reviews: MATH-UH 1012](/courses/MATH-UH%201012)');

    await getJson(`${apiUrl}/api/ask`, { method: 'POST', headers, body: JSON.stringify({ question: 'What are the easiest math courses?', stream: false }) });
    const ranking = geminiCalls.filter((call) => call.url.includes(':streamGenerateContent')).at(-1)!.prompt;
    expect(ranking).toContain('[1] Courses in MATH-UH, ranked easiest first, by how hard students found them');
    expect(ranking).toContain('1. MATH-UH 1012 Calculus: difficulty 3.4 out of 5, overall 4.2 out of 5, from 7 ratings (5 positive, 1 negative), Feb 2023 to Apr 2026. Students like it.');
  });

  it('reads a plan request into codes the term has and rules the planner can use', async () => {
    const post = (body: Record<string, unknown>) => fetch(`${apiUrl}/api/plan`, { method: 'POST', headers, body: JSON.stringify(body) });
    const response = await post({ term: 'Fall 2026', text: 'calc with Dania, an arts core, nothing before 9, fridays off, 3 classes a day at most, no back to back', history: [{ role: 'user', text: 'A seven-week course can be 71 or 72' }], current: { wants: [{ label: 'Calculus', codes: ['MATH-UH 1012'], sessions: ['71', '72'] }] } });
    expect(response.status).toBe(200);
    const plan = (await response.json()) as { wants: unknown; missing: unknown; rules: unknown; reply: string };
    // The Q-suffixed code finds this term's course; a code the term does not have is dropped and said to be missing.
    expect(plan.wants).toEqual([{ label: '', codes: ['MATH-UH 1012'], sessions: [] }]);
    expect(plan.reply).toBe('I added Calculus and kept your time preferences.');
    expect(plan.missing).toEqual(['an Arts Core', 'Nobody Here is not teaching this term']);
    expect(plan.rules).toEqual({ earliest: '09:00', latest: '', requiredStarts: [], avoidStarts: [], daysOff: ['Fri', 'Sat'], maxPerDay: 3, noBackToBack: true, shape: 'compact', waitlisted: false, bestRated: true, prefer: ['Rana Dania'], avoid: [], place: [] });
    const call = geminiCalls.at(-1)!;
    expect(call.prompt).toContain('MATH-UH 1012 · Calculus');
    expect(call.prompt).toContain('Current plan:\n- Calculus: MATH-UH 1012 (sessions 71, 72)');
    expect(call.prompt).toContain('A seven-week course can be 71 or 72');
    expect(call.body.systemInstruction.parts[0].text).toContain('71/A71 and 72/A72 are both seven-week sessions');
    const exact = await post({ term: 'Fall 2026', text: 'calc with Dania, include an 8:30am class and a 5pm class' });
    expect(await exact.json()).toMatchObject({ rules: { earliest: '', latest: '', requiredStarts: ['08:30', '17:00'], avoidStarts: [] } });
    expect((await post({ term: 'Fall 1999', text: 'calc' })).status).toBe(404);
    expect((await post({ term: 'Fall 2026', text: ' ' })).status).toBe(400);
  });

  it('handles named courses and exact times without a model call', async () => {
    const post = (body: Record<string, unknown>) => getJson(`${apiUrl}/api/plan`, { method: 'POST', headers, body: JSON.stringify({ term: 'Fall 2026', ...body }) });
    const calls = geminiCalls.length;
    const named = await post({ text: 'calc' });
    expect(named.wants).toEqual([{ label: '', codes: ['MATH-UH 1012'], sessions: [] }]);
    const timed = await post({ text: 'I want on 8.30 am class and 5.00pm class', current: { wants: named.wants, rules: named.rules } });
    expect(timed.wants).toEqual(named.wants);
    expect(timed.rules.requiredStarts).toEqual(['08:30', '17:00']);
    const excluded = await post({ text: 'no 8:30am or 5pm classes', current: { wants: named.wants, rules: timed.rules } });
    expect(excluded.rules).toMatchObject({ requiredStarts: [], avoidStarts: ['08:30', '17:00'] });
    expect(geminiCalls.length).toBe(calls);
  });

  it('validates questions', async () => {
    const empty = await fetch(`${apiUrl}/api/ask`, { method: 'POST', headers, body: JSON.stringify({ question: '  ' }) });
    expect(empty.status).toBe(400);
  });
});
