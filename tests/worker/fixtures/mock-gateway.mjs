import http from 'node:http';
import fs from 'node:fs/promises';

let sequence = 0;
http.createServer(async (request, response) => {
  try {
    const chunks = [];
    for await (const part of request) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (request.url !== '/v1/chat/completions' || body.model !== 'approved-model' || body.stream !== true) throw new Error('Unexpected mock request');
    const content = JSON.stringify(body.messages);
    const priorUser = body.messages.filter(message => message.role === 'user').length > 1;
    const priorAssistant = body.messages.some(message => message.role === 'assistant' && JSON.stringify(message.content).includes('mock-adapter-ok'));
    const evidence = { sequence: ++sequence, model: body.model, priorUser, priorAssistant, pinnedInstruction: content.includes('PINNED_AGENT_INSTRUCTION_123'), hostileConfigPresent: content.includes('hostile-provider') };
    await fs.appendFile('/evidence/requests.jsonl', JSON.stringify(evidence) + '\n');
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.write(chunk({ role: 'assistant' }));
    response.write(chunk({ content: `mock-adapter-ok prior_user=${priorUser} prior_assistant=${priorAssistant}` }));
    response.write(chunk({}, 'stop'));
    response.end('data: [DONE]\n\n');
  } catch { response.writeHead(500); response.end('{"error":"mock request rejected"}'); }
}).listen(19497, '0.0.0.0');
