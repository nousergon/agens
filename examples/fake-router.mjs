import { createServer } from 'node:http';
import process from 'node:process';

// Set EXAMPLE_ROUTER_KEY to require that bearer token on every route.
const key = process.env.EXAMPLE_ROUTER_KEY;
if (key === '') throw new Error('EXAMPLE_ROUTER_KEY is set but empty');

createServer((request, response) => {
  if (key !== undefined && request.headers.authorization !== `Bearer ${key}`) {
    response.writeHead(401).end();
    return;
  }
  if (request.method === 'GET' && request.url === '/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ object: 'list', data: [{ id: 'example-model', object: 'model' }, { id: 'example-plan', object: 'model', mode: 'claude-plan' }] }));
    return;
  }
  // What krepis-agent reads to find the Claude model behind a router name.
  if (request.method === 'GET' && request.url === '/v1/model/info') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      data: [{ model_name: 'example-plan', litellm_params: { model: 'anthropic/claude-plan/claude-example' } }],
    }));
    return;
  }
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
    response.writeHead(404).end();
    return;
  }

  request.resume();
  request.on('end', () => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      model: 'example-served-model',
      choices: [{ message: { role: 'assistant', content: 'Hi! How can I help?' } }],
    }));
  });
}).listen(8787, '127.0.0.1', () => {
  process.stdout.write('Fake router ready on port 8787\n');
});
