/**
 * The Node ⇄ Web adapter on its own: the request URL keeps a fixed origin, headers survive both ways, and a client
 * going away aborts the request and cancels the response body.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { drainRequest, toWebRequest, writeWebResponse } from '../../src/transport/node-web.js';

const ORIGIN = 'http://mcp.invalid';

function fakeReq(url: string, headers: IncomingMessage['headers'], method = 'POST'): IncomingMessage {
  return Object.assign(Readable.from([Buffer.from('{}')]), { url, headers, method }) as unknown as IncomingMessage;
}

/** Serve one request with `handle`, send it, and return the server's port and a close function. */
async function serve(handle: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handle);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function until(check: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

test('the request URL keeps the fixed origin, whatever the Host header or an absolute-form target says', () => {
  const plain = toWebRequest(fakeReq('/mcp?x=1', { host: 'evil.example' }), ORIGIN);
  assert.equal(plain.url, `${ORIGIN}/mcp?x=1`);
  const absolute = toWebRequest(fakeReq('http://evil.example:8080/mcp?x=1', { host: 'evil.example' }), ORIGIN);
  assert.equal(absolute.url, `${ORIGIN}/mcp?x=1`);
});

test('a repeated request header is appended, not overwritten; GET and a pre-read body carry no body', () => {
  const r = toWebRequest(fakeReq('/mcp', { accept: 'application/json', 'x-multi': ['a', 'b'] }), ORIGIN);
  assert.equal(r.headers.get('x-multi'), 'a, b');
  assert.equal(r.headers.get('accept'), 'application/json');
  assert.ok(r.body, 'a POST streams its body');
  assert.equal(toWebRequest(fakeReq('/mcp', {}, 'GET'), ORIGIN).body, null);
  assert.equal(toWebRequest(fakeReq('/mcp', {}), ORIGIN, true).body, null, 'the host already read it');
});

test('every set-cookie header of the response is kept, alongside the other headers', async () => {
  const srv = await serve((_req, res) => {
    const headers = new Headers({ 'content-type': 'text/plain' });
    headers.append('set-cookie', 'a=1');
    headers.append('set-cookie', 'b=2');
    void writeWebResponse(res, new Response('ok', { status: 201, headers }));
  });
  try {
    const got = await new Promise<{ status: number; cookies: string[] | undefined; type: string | undefined; body: string }>((done, fail) => {
      request({ host: '127.0.0.1', port: srv.port, path: '/' }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => done({ status: res.statusCode ?? 0, cookies: res.headers['set-cookie'], type: res.headers['content-type'], body }));
      }).on('error', fail).end();
    });
    assert.equal(got.status, 201);
    assert.deepEqual(got.cookies, ['a=1', 'b=2']);
    assert.equal(got.type, 'text/plain');
    assert.equal(got.body, 'ok');
  } finally {
    await srv.close();
  }
});

test('a client going away aborts the request signal and cancels a response body still streaming', async () => {
  let signal: AbortSignal | undefined;
  let cancelled = false;
  const srv = await serve((req, res) => {
    signal = toWebRequest(req, ORIGIN, false, res).signal;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: first\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    void writeWebResponse(res, new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
  });
  try {
    await new Promise<void>((done, fail) => {
      const req = request({ host: '127.0.0.1', port: srv.port, path: '/mcp', method: 'POST' }, (res) => {
        res.once('data', () => {
          req.destroy();
          done();
        });
      });
      req.on('error', () => undefined);
      req.end('{}');
      setTimeout(() => fail(new Error('no first event')), 2000).unref();
    });
    await until(() => cancelled && signal?.aborted === true);
  } finally {
    await srv.close();
  }
});

test('a response the client read to the end does not abort the request signal', async () => {
  let signal: AbortSignal | undefined;
  let written: Promise<void> | undefined;
  const srv = await serve((req, res) => {
    signal = toWebRequest(req, ORIGIN, false, res).signal;
    written = writeWebResponse(res, new Response('done'));
  });
  try {
    await fetch(`http://127.0.0.1:${srv.port}/mcp`, { method: 'POST', body: '{}' }).then((r) => r.text());
    await written;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(signal?.aborted, false);
  } finally {
    await srv.close();
  }
});

test('drainRequest resumes a body nobody read, and leaves an ended one alone', () => {
  let resumed = 0;
  const unread = { readableEnded: false, destroyed: false, resume: () => (resumed += 1) } as unknown as IncomingMessage;
  drainRequest(unread);
  assert.equal(resumed, 1);
  const ended = { readableEnded: true, destroyed: false, resume: () => (resumed += 1) } as unknown as IncomingMessage;
  drainRequest(ended);
  assert.equal(resumed, 1);
});
