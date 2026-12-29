import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { McpService } from '@api/integrations/mcp/mcp.service';

const base = { instanceName: 'demo', to: '5511999999999', idempotencyKey: 'key-12345' };
const reply = { type: 'reply', displayText: 'Yes', id: 'yes' };

describe('McpService tools', () => {
  const send = {
    sendMedia: vi.fn(),
    sendButtons: vi.fn(),
    sendCarousel: vi.fn(),
    sendPollVote: vi.fn(),
    sendProduct: vi.fn(),
  };
  const business = { fetchCatalog: vi.fn() };
  const audit = vi.fn();
  let stored: any;
  let client: Client;

  const connect = async (scopes: string[]) => {
    const prisma = {
      mcpConnection: {
        findUnique: async () => ({ status: 'approved', instances: [{ instance: { name: 'demo' } }] }),
      },
      mcpIdempotencyKey: {
        findUnique: async () => stored,
        upsert: async ({ create }: any) => (stored = create),
      },
      mcpAuditEvent: { create: audit },
    };
    const service = new McpService(prisma as any, {} as any, send as any, {} as any, {} as any, business as any);
    const server = (service as any).createServer({
      token: 't',
      clientId: 'c',
      scopes,
      extra: { connectionId: 'connection' },
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test', version: '1' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  };

  const call = async (name: string, args: Record<string, unknown>) => {
    const result: any = await client.callTool({ name, arguments: args });
    const text = result.content[0].text;
    try {
      return { isError: !!result.isError, body: JSON.parse(text) };
    } catch {
      return { isError: !!result.isError, body: text };
    }
  };

  beforeEach(async () => {
    vi.resetAllMocks();
    stored = null;
    Object.values(send).forEach((mock) => mock.mockResolvedValue({ status: 'SENT' }));
    await connect(['evolution:read', 'evolution:message']);
  });

  it('lists every tool with a usable input schema', async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(19);
    const buttons: any = tools.find(({ name }) => name === 'send_buttons')?.inputSchema.properties?.buttons;
    expect(buttons.items.anyOf ?? buttons.items.oneOf).toHaveLength(4);
  });

  it('sends buttons once per idempotency key', async () => {
    const args = { ...base, title: 'Hi', imageUrl: 'https://example.com/a.png', buttons: [reply] };
    expect((await call('send_buttons', args)).isError).toBe(false);
    expect((await call('send_buttons', args)).body).toEqual({ status: 'SENT' });
    expect(send.sendButtons).toHaveBeenCalledTimes(1);
    expect(send.sendButtons).toHaveBeenCalledWith(
      { instanceName: 'demo' },
      expect.objectContaining({
        number: base.to,
        title: 'Hi',
        thumbnailUrl: 'https://example.com/a.png',
        buttons: [reply],
      }),
    );
  });

  it('rejects a button without the field its type needs', async () => {
    const args = { ...base, title: 'Hi', buttons: [{ type: 'url', displayText: 'Open' }] };
    expect((await call('send_buttons', args)).isError).toBe(true);
    expect(send.sendButtons).not.toHaveBeenCalled();
  });

  it('accepts the largest carousel the schema allows', async () => {
    const cards = Array.from({ length: 10 }, () => ({
      body: 'Card',
      footer: 'Footer',
      imageUrl: 'https://example.com/a.png',
      buttons: [reply, reply, reply],
    }));
    expect(await call('send_carousel', { ...base, body: 'Offers', cards })).toEqual({
      isError: false,
      body: { status: 'SENT' },
    });
    expect(send.sendCarousel).toHaveBeenCalledWith({ instanceName: 'demo' }, { number: base.to, body: 'Offers', cards });
  });

  it('reports why the API rejected a poll vote and audits a short code', async () => {
    send.sendPollVote.mockRejectedValue({ status: 400, error: 'Bad Request', message: [{ available: ['A', 'B'] }] });
    const vote = { remoteJid: 'x@g.us', messageId: 'ID', fromMe: false, options: ['C'] };
    const result = await call('vote_poll', { instanceName: 'demo', idempotencyKey: 'key-12345', ...vote });
    expect(result).toEqual({
      isError: true,
      body: { error: 'request_rejected', details: [{ available: ['A', 'B'] }] },
    });
    expect(audit.mock.calls[0][0].data.errorCode).toBe('request_rejected');
  });

  it('lists products and sends one with bare base64', async () => {
    business.fetchCatalog.mockResolvedValue({ wuid: '551@s.whatsapp.net', catalog: [] });
    await call('list_products', { instanceName: 'demo', limit: 5 });
    expect(business.fetchCatalog).toHaveBeenCalledWith({ instanceName: 'demo' }, { number: undefined, limit: 5 });
    await call('send_product', {
      ...base,
      productId: 'p1',
      businessOwnerJid: '551@s.whatsapp.net',
      productImage: 'data:image/png;base64,aGVsbG8=',
    });
    expect(send.sendProduct).toHaveBeenCalledWith(
      { instanceName: 'demo' },
      { number: base.to, productId: 'p1', businessOwnerJid: '551@s.whatsapp.net', productImage: 'aGVsbG8=' },
    );
  });

  it('sends data URL media as bare base64 with its mimetype', async () => {
    await call('send_media_message', { ...base, mediatype: 'image', media: 'data:image/png;base64,aGVsbG8=' });
    expect(send.sendMedia).toHaveBeenCalledWith(
      { instanceName: 'demo' },
      expect.objectContaining({ media: 'aGVsbG8=', mimetype: 'image/png' }),
    );
  });

  it('refuses to send without the message scope', async () => {
    await connect(['evolution:read']);
    const result = await call('send_buttons', { ...base, title: 'Hi', buttons: [reply] });
    expect(result.body.error).toBe('permission_denied');
    expect(send.sendButtons).not.toHaveBeenCalled();
  });
});
