import { proto } from 'baileys';
import { createCipheriv, createHash, createHmac, randomBytes } from 'crypto';
import { describe, expect, it, vi } from 'vitest';

// The channel services and server.module import each other; the module is not needed here.
vi.mock('@api/server.module', () => ({ chatbotController: { emit: vi.fn() } }));

import { BaileysStartupService } from '@api/integrations/channel/whatsapp/whatsapp.baileys.service';

const own = '5511900000001@s.whatsapp.net';
const secret = randomBytes(32);
const group = '120363000000000000@g.us';
const pn = (n: number) => `551190000001${n}@s.whatsapp.net`;
const lid = (n: number) => `20000000000000${n}@lid`;

const encrypt = (voter: string, options: string[]) => {
  const plaintext = proto.Message.PollVoteMessage.encode({
    selectedOptions: options.map((option) => createHash('sha256').update(option).digest()),
  }).finish();
  const info = Buffer.concat([Buffer.from('POLL1'), Buffer.from(own), Buffer.from(voter), Buffer.from('Poll Vote'), Buffer.from([1])]);
  const baseKey = createHmac('sha256', Buffer.alloc(32)).update(secret).digest();
  const encIv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', createHmac('sha256', baseKey).update(info).digest(), encIv);
  cipher.setAAD(Buffer.from(`POLL1\u0000${voter}`));
  const encPayload = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  // Base64 text, as the messages are stored.
  return { encPayload: encPayload.toString('base64'), encIv: encIv.toString('base64') };
};

const update = (key: Record<string, unknown>, vote: Record<string, unknown>, messageTimestamp = 1, pollId = 'POLL1') => ({
  key,
  messageTimestamp,
  message: { pollUpdateMessage: { vote, pollCreationMessageKey: { id: pollId, remoteJid: lid(1), fromMe: true } } },
});

async function results(remoteJid: string, updates: unknown[]) {
  const service = Object.create(BaileysStartupService.prototype);
  const poll = {
    key: { id: 'POLL1', remoteJid, fromMe: true },
    message: {
      pollCreationMessageV3: { name: 'Lunch?', options: [{ optionName: 'Pizza' }, { optionName: 'Sushi' }] },
      messageContextInfo: { messageSecret: secret.toString('base64') },
    },
  };
  Object.assign(service, {
    instance: { name: 'baileys-test', wuid: own },
    instanceId: 'instance-id',
    logger: { log: vi.fn(), error: vi.fn(), verbose: vi.fn(), warn: vi.fn(), info: vi.fn() },
    client: { user: { id: own } },
    getMessage: vi.fn(async (_key: unknown, full?: boolean) => (full ? poll : poll.message)),
    prismaRepository: { message: { findMany: vi.fn(async () => updates) } },
  });
  return (await service.baileysDecryptPollVote({ id: 'POLL1', remoteJid })).poll;
}

describe('BaileysStartupService.baileysDecryptPollVote', () => {
  it('counts a vote keyed by LID when asked by phone number, under the voter number', async () => {
    const key = { remoteJid: lid(1), remoteJidAlt: pn(1), participant: '', fromMe: false };
    const poll = await results(pn(1), [update(key, { selectedOptions: ['Pizza'] })]);
    expect(poll.totalVotes).toBe(1);
    expect(poll.results.Pizza).toEqual({ votes: 1, voters: [pn(1)] });
  });

  it('counts every group member and our own vote separately', async () => {
    const member = (n: number) => ({ remoteJid: group, participant: lid(n), participantAlt: pn(n), fromMe: false });
    const poll = await results(group, [
      update(member(1), { selectedOptions: ['Pizza'] }),
      update(member(2), encrypt(lid(2), ['Pizza'])),
      update({ remoteJid: group, participant: lid(9), fromMe: true }, { selectedOptions: ['Sushi'] }),
      update(member(3), { selectedOptions: ['Sushi'] }, 1, 'OTHER-POLL'),
    ]);
    expect(poll.totalVotes).toBe(3);
    expect(poll.results.Pizza).toEqual({ votes: 2, voters: [pn(1), pn(2)] });
    expect(poll.results.Sushi).toEqual({ votes: 1, voters: [own] });
  });

  it('uses the latest vote and drops a removed one', async () => {
    const key = (n: number) => ({ remoteJid: lid(n), remoteJidAlt: pn(n), fromMe: false });
    const poll = await results(pn(1), [
      update(key(1), { selectedOptions: ['Pizza'] }, 1),
      update(key(1), { selectedOptions: ['Sushi'] }, 2),
      update(key(2), { selectedOptions: ['Pizza'] }, 1),
      update(key(2), { ...encrypt(lid(2), []), selectedOptions: [] }, 2),
    ]);
    expect(poll.totalVotes).toBe(1);
    expect(poll.results).toEqual({ Pizza: { votes: 0, voters: [] }, Sushi: { votes: 1, voters: [pn(1)] } });
  });

  it('keeps the earlier vote when a later one cannot be decrypted', async () => {
    const key = { remoteJid: lid(1), remoteJidAlt: pn(1), fromMe: false };
    const broken = { ...encrypt(lid(5), ['Sushi']), selectedOptions: [] };
    const poll = await results(pn(1), [update(key, { selectedOptions: ['Pizza'] }, 1), update(key, broken, 2)]);
    expect(poll.results.Pizza.votes).toBe(1);
  });
});
