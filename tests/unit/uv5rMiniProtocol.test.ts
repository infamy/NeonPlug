import { describe, it, expect } from 'vitest';
import { UV5RMiniProtocol } from '../../src/radios/uv5rmini/protocol';
import {
  parseChannelsFromImage,
  writeChannelToImage,
} from '../../src/radios/uv5rmini/channelFormat';
import { channelToUv5rMiniRaw, uv5rMiniRawToChannel } from '../../src/radios/uv5rmini/channelMapping';
import { BAOFENG_BLOCK_SIZE, BAOFENG_CHANNEL_SIZE, BAOFENG_MEM_SIZES } from '../../src/radios/uv5rmini/constants';
import { UV5RMINI_CAPABILITIES } from '../../src/radios/uv5rmini/capabilities';
import { importChannelsFromCSV } from '../../src/services/csv/csvImporter';
import { validateChannel } from '../../src/services/validation/channelValidator';
import { NO_TX_FREQUENCY } from '../../src/services/validation/frequencyValidator';
import { planWritableCodeplug } from '../../src/services/validation/writeFilter';
import { writeFilterOptionsFor } from '../../src/services/writeFilterOptions';
import { createDefaultChannel } from '../../src/utils/channelHelpers';
import receiveOnlyCsv from '../fixtures/uv5rmini/receive-only.csv?raw';
import type { Channel } from '../../src/models';

// writeChannels fills a fresh image with 0xff (the radio's empty-channel marker)
// and uploads the whole channel region, so a call with no valid channels would
// erase every channel on the radio. The app UI guards this (Toolbar disables
// Write on an empty codeplug); the protocol must guard it too for direct
// callers such as the planned libneonplug library.
describe('UV5RMiniProtocol write guards', () => {
  it('refuses to write without a connection', async () => {
    const proto = new UV5RMiniProtocol();
    await expect(proto.writeChannels([])).rejects.toThrow(/Not connected/);
  });

  it('refuses to write an empty channel list', async () => {
    const proto = new UV5RMiniProtocol();
    // Bypass the connection guard to reach the empty-list guard.
    (proto as unknown as { connection: object }).connection = {};
    await expect(proto.writeChannels([])).rejects.toThrow(/Refusing to write/);
  });

  it('refuses when every channel is outside the valid number range', async () => {
    const proto = new UV5RMiniProtocol();
    (proto as unknown as { connection: object }).connection = {};
    const outOfRange = { number: 0 } as Channel;
    await expect(proto.writeChannels([outOfRange])).rejects.toThrow(/Refusing to write/);
  });
});

const TX_OFF = [0xff, 0xff, 0xff, 0xff];

describe('UV5R-Mini channel TX lockout', () => {
  it.each([
    { rxFrequency: 162.55, txFrequency: 162.55, forbidTx: true },
    { rxFrequency: 156.8, txFrequency: 0, forbidTx: true },
    { rxFrequency: 156.8, txFrequency: 0, forbidTx: false },
    { rxFrequency: 156.8, txFrequency: NO_TX_FREQUENCY, forbidTx: false },
  ])('encodes disabled TX for %o', (frequencies) => {
    const channel = createDefaultChannel({ number: 1, name: 'RX only', ...frequencies });
    const raw = channelToUv5rMiniRaw(channel);
    expect(raw).toMatchObject({ duplex: 'off', txFreqHz: 0 });
    expect([...raw.rawBytes.subarray(4, 8)]).toEqual(TX_OFF);

    const image = new Uint8Array(BAOFENG_CHANNEL_SIZE);
    writeChannelToImage(image, 0, raw);
    expect([...image.subarray(4, 8)]).toEqual(TX_OFF);
    const [parsed] = parseChannelsFromImage(image);
    expect(parsed).toMatchObject({ duplex: 'off', txFreqHz: 0 });
    expect(uv5rMiniRawToChannel(parsed)).toMatchObject({
      rxFrequency: channel.rxFrequency, txFrequency: NO_TX_FREQUENCY, forbidTx: true,
    });
  });

  it('reads a legacy all-zero TX field as locked out and rewrites it as all-FF', () => {
    const channel = createDefaultChannel({ number: 1, rxFrequency: 156.8 });
    const image = channelToUv5rMiniRaw(channel).rawBytes;
    image.fill(0, 4, 8);
    const [parsed] = parseChannelsFromImage(image);
    const readback = uv5rMiniRawToChannel(parsed);
    expect(readback).toMatchObject({ rxFrequency: 156.8, txFrequency: NO_TX_FREQUENCY, forbidTx: true });
    writeChannelToImage(image, 0, channelToUv5rMiniRaw(readback));
    expect([...image.subarray(4, 8)]).toEqual(TX_OFF);
  });

  it.each([
    { rxFrequency: 146.52, txFrequency: 146.52, duplex: '', txCtcssDcs: { type: 'None' } },
    { rxFrequency: 145.32, txFrequency: 144.72, duplex: '-', txCtcssDcs: { type: 'CTCSS', value: 114.8 } },
  ] as const)('keeps simplex and repeater TX enabled for %o', ({ duplex, ...frequencies }) => {
    const channel = createDefaultChannel({ number: 1, forbidTx: false, ...frequencies });
    const image = new Uint8Array(BAOFENG_CHANNEL_SIZE);
    writeChannelToImage(image, 0, channelToUv5rMiniRaw(channel));
    const [parsed] = parseChannelsFromImage(image);
    expect(parsed.duplex).toBe(duplex);
    expect(uv5rMiniRawToChannel(parsed)).toMatchObject({ ...frequencies, forbidTx: false });
  });

  it('carries all 25 receive-only CSV channels through write preflight and protocol readback', async () => {
    const { channels = [], errors } = importChannelsFromCSV(receiveOnlyCsv);
    expect(errors).toBeUndefined();
    expect(channels).toHaveLength(25);
    const options = writeFilterOptionsFor('UV5R-Mini', UV5RMINI_CAPABILITIES, false);
    const [first] = channels;
    const missingTx = { ...first, number: 100, forbidTx: false };
    const outsideRx = { ...first, number: 101, rxFrequency: 300 };
    const plan = planWritableCodeplug([...channels, missingTx, outsideRx], [], [], options);
    expect(plan.droppedChannels).toEqual([missingTx, outsideRx]);
    expect(validateChannel(first, options.bandLimits, 999, options)).toEqual([]);

    const image = new Uint8Array(BAOFENG_MEM_SIZES[0]).fill(0xff);
    const erasedBlock = new Uint8Array(BAOFENG_BLOCK_SIZE).fill(0xff);
    const writer = Object.assign(new UV5RMiniProtocol(), {
      connection: {
        handshakeUpload: async () => {},
        writeBlock: async (addr: number, block: Uint8Array) => { image.set(block, addr); },
      },
    });
    await writer.writeChannels(plan.channels);
    for (const channel of channels) {
      const offset = (channel.number - 1) * BAOFENG_CHANNEL_SIZE;
      expect([...image.subarray(offset + 4, offset + 8)]).toEqual(TX_OFF);
    }

    const reader = Object.assign(new UV5RMiniProtocol(), {
      connection: {
        readBlock: async (addr: number) =>
          addr < image.length ? image.subarray(addr, addr + BAOFENG_BLOCK_SIZE) : erasedBlock,
      },
    });
    expect(await reader.readChannels()).toMatchObject(channels.map(({ number, name, rxFrequency }) => ({
      number, name, rxFrequency, txFrequency: NO_TX_FREQUENCY, forbidTx: true,
    })));
  });
});
