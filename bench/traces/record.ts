/**
 * Turn real OpenCode agent sessions into a Mooncake-style trace that AIPerf can
 * replay (one JSON object per model call).
 *
 * Only numbers leave the database: when each call started, how many tokens went
 * in and out, and which 512-token blocks of the prompt repeat an earlier call.
 * No prompt or answer text is read.
 *
 *   pnpm --filter @offlinegpt/bench record-trace --out ours.jsonl [--db <opencode.db>]
 *     [--sessions 10] [--stagger 2000] [--max-gap 60000]
 */
import { Database } from "bun:sqlite";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

const BLOCK = 512;

const { values } = parseArgs({
  options: {
    db: { type: "string", default: join(homedir(), ".local", "share", "opencode", "opencode.db") },
    out: { type: "string" },
    sessions: { type: "string", default: "10" },
    "min-calls": { type: "string", default: "3" },
    // Sessions happened days apart; replay them close together, keeping the pauses
    // between calls (tool runs) but capping long idle gaps. Milliseconds.
    stagger: { type: "string", default: "2000" },
    "max-gap": { type: "string", default: "60000" },
  },
});
if (!values.out) throw new Error("Pass --out <file.jsonl>.");

const assistantSchema = z.object({
  role: z.literal("assistant"),
  time: z.object({ created: z.number() }),
  tokens: z.object({
    input: z.number(),
    output: z.number(),
    reasoning: z.number().default(0),
    cache: z.object({ read: z.number(), write: z.number() }),
  }),
});

type Call = { sessionId: string; at: number; prompt: number; output: number; cachedAtStart: number };

const db = new Database(values.db, { readonly: true });
// json_extract keeps message text out of this process entirely.
const rows = db.query<{ session_id: string; data: string }, []>(`
  select m.session_id, json_object(
    'role', json_extract(m.data, '$.role'),
    'time', json_object('created', json_extract(m.data, '$.time.created')),
    'tokens', json_extract(m.data, '$.tokens')
  ) as data
  from message m
  where json_extract(m.data, '$.role') = 'assistant'
  order by m.time_created
`).all();

const bySession = new Map<string, Call[]>();
for (const row of rows) {
  const parsed = assistantSchema.safeParse(JSON.parse(row.data));
  if (!parsed.success) continue;
  const { tokens, time } = parsed.data;
  const prompt = tokens.input + tokens.cache.read + tokens.cache.write;
  const output = tokens.output + tokens.reasoning;
  if (prompt === 0 || output === 0) continue; // failed or cancelled calls
  const calls = bySession.get(row.session_id) ?? [];
  calls.push({ sessionId: row.session_id, at: time.created, prompt, output, cachedAtStart: tokens.cache.read });
  bySession.set(row.session_id, calls);
}

const chosen = [...bySession.values()]
  .filter((calls) => calls.length >= Number(values["min-calls"]))
  .sort((a, b) => (b.at(-1)?.at ?? 0) - (a.at(-1)?.at ?? 0))
  .slice(0, Number(values.sessions));
if (!chosen.length) throw new Error("No sessions with enough model calls were found.");

// Block ids: a shared system-prompt prefix gets the same ids in every session;
// each session then grows its own prefix, which later calls repeat.
let nextId = 0;
const sharedSystem: number[] = [];
const records: Array<{ timestamp: number; line: string }> = [];
const stagger = Number(values.stagger);
const maxGap = Number(values["max-gap"]);

chosen.forEach((calls, sessionIndex) => {
  const first = calls[0];
  if (!first) return;
  const systemBlocks = Math.floor(first.cachedAtStart / BLOCK);
  while (sharedSystem.length < systemBlocks) sharedSystem.push(nextId++);
  let prefix: number[] = sharedSystem.slice(0, systemBlocks);
  let timestamp = sessionIndex * stagger;
  let previousAt = first.at;
  for (const call of calls) {
    timestamp += Math.min(call.at - previousAt, maxGap);
    previousAt = call.at;
    const blocks = Math.ceil(call.prompt / BLOCK);
    const kept = prefix.slice(0, Math.min(prefix.length, blocks));
    const hashIds = [...kept];
    while (hashIds.length < blocks) hashIds.push(nextId++);
    // The next call usually resends this whole prompt plus the answer and tool output.
    prefix = hashIds.slice(0, Math.floor(call.prompt / BLOCK));
    records.push({ timestamp, line: JSON.stringify({
      timestamp,
      session_id: `session-${sessionIndex}`,
      input_length: call.prompt,
      output_length: call.output,
      hash_ids: hashIds,
    }) });
  }
});

const lines = records.sort((a, b) => a.timestamp - b.timestamp).map((record) => record.line);
writeFileSync(values.out, `${lines.join("\n")}\n`);
const prompts = chosen.flat().map((call) => call.prompt).sort((a, b) => a - b);
console.error(JSON.stringify({
  sessions: chosen.length,
  calls: lines.length,
  medianPromptTokens: prompts[Math.floor(prompts.length / 2)],
  maxPromptTokens: prompts.at(-1),
  out: values.out,
}));
