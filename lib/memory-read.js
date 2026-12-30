// memory_read: bounded, read-only event recall scoped to the calling agent's own session.
import { readEventsSnapshot } from './replay-context.js';

export const MEMORY_READ_MAX_CHARS = 12000;
export const MEMORY_READ_EVENT_TYPES = Object.freeze([
  'user/message', 'assistant/message', 'tool/result', 'tool/call', 'system/message', 'developer/message', 'compaction/summary',
]);
const ALLOWED = new Set(MEMORY_READ_EVENT_TYPES);

export async function memoryReadFromSession(session, seq, options = {}) {
  const maxChars = Number.isInteger(options.maxChars) && options.maxChars > 0 ? options.maxChars : MEMORY_READ_MAX_CHARS;
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('memory_read: seq must be a non-negative integer');
  let events;
  if (typeof session?.readEvents === 'function') {
    events = await session.readEvents(seq, seq + 1);
  } else {
    events = await readEventsSnapshot(session);
  }
  const event = (Array.isArray(events) ? events : []).find(item => item?.seq === seq);
  if (event === undefined) throw new Error('memory_read: no event at seq ' + seq);
  if (!ALLOWED.has(event.type)) throw new Error('memory_read: event type ' + event.type + ' is not a readable conversation event');
  let content;
  try { content = JSON.stringify(event.data); } catch { content = undefined; }
  if (typeof content !== 'string') content = String(event.data ?? '');
  const truncated = content.length > maxChars;
  return { seq: event.seq, type: event.type, content: truncated ? content.slice(0, maxChars) + '…[truncated]' : content };
}

export function buildMemoryReadDefinition(defineTool) {
  if (typeof defineTool !== 'function') throw new TypeError('defineTool is required');
  return defineTool({
    name: 'memory_read',
    description: 'Return one original session event of the current agent by its numeric seq (conversation events only, bounded length). Use it to verify facts omitted from a summary; do not guess.',
    parameters: {
      seq: { type: 'integer', required: true, description: 'Session event seq to read.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          seq: { type: 'integer', required: true, description: 'Read seq.' },
          type: { type: 'string', required: true, description: 'Session event type.' },
          content: { type: 'string', required: true, description: 'Canonical JSON of the event data (bounded).' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: 'seq=' + value.seq + ' type=' + value.type + '\n' + value.content }],
    },
    async execute(args, exec) {
      const agent = exec?.agent;
      if (agent === undefined || agent?.session === undefined) throw new Error('memory_read requires an agent session');
      return await memoryReadFromSession(agent.session, args?.seq);
    },
  });
}
