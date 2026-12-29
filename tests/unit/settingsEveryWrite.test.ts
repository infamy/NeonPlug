import { describe, it, expect, vi } from 'vitest';
import { createDefaultChannel } from '../../src/utils/channelHelpers';
import { BAOFENG_MEM_TOTAL } from '../../src/radios/uv5rmini/constants';
import { shouldWriteSettings } from '../../src/utils/settingsWritePlan';
import { getCapabilitiesForModel } from '../../src/radios/capabilities';
import { buildWriteConfirmation } from '../../src/components/layout/writeConfirmation';
import { UV5RMiniProtocol } from '../../src/radios/uv5rmini/protocol';
import {
  UV5RMINI_SETTINGS_OFFSET,
  parseUv5rMiniSettings,
  writeUv5rMiniSettings,
  type Uv5rMiniSettings,
} from '../../src/radios/uv5rmini/settingsFormat';
import type { RadioSettings } from '../../src/models/RadioSettings';

/**
 * #206: a codeplug read from one UV5R-Mini and written unchanged to another
 * copied the channels and none of the settings, because settings went out only
 * once one had been edited. The vendor CPS writes them every time.
 *
 * The two settings objects below are the reporter's own, from the exports
 * attached to the issue: the configured radio, and the second radio out of the
 * box. They differ in seven fields.
 */
const CONFIGURED = {
  squelch: 3, savemode: 1, vox: 4, backlight: 4, dualstandby: 1, tot: 8, beep: 0, voicesw: false,
  voice: 0, sidetone: 0, scanmode: 1, pttid: 0, pttdly: 5, chadistype: 0, chbdistype: 0, bcl: false,
  autolock: false, alarmmode: 0, alarmtone: true, tailclear: true, rpttailclear: 5, rpttaildet: 5,
  roger: false, aOrB: 0, fmenable: false, chaworkmode: 1, chbworkmode: 0, keylock: false,
  powerondistype: 1, voxdlytime: 6, menuquittime: 0, dispani: false, totalarm: 0, ctsdcsscantype: 0,
  hangup: 1, voxsw: false, inputdtmf: false,
} as unknown as Uv5rMiniSettings;

const OUT_OF_BOX = {
  ...CONFIGURED, backlight: 1, dualstandby: 0, beep: 1, voicesw: true, chbworkmode: 1,
  powerondistype: 0, menuquittime: 1,
} as unknown as Uv5rMiniSettings;

describe('which writes send the settings', () => {
  it('sends them on every write for a radio that opts in, edited or not', () => {
    expect(shouldWriteSettings(true, 0, true)).toBe(true);
    expect(shouldWriteSettings(true, 3, true)).toBe(true);
  });

  it('only sends edits for radios that have not opted in', () => {
    expect(shouldWriteSettings(true, 0, undefined)).toBe(false);
    expect(shouldWriteSettings(true, 2, undefined)).toBe(true);
  });

  it('sends nothing with no settings loaded', () => {
    expect(shouldWriteSettings(false, 0, true)).toBe(false);
  });

  it('is turned on for the UV5R-Mini and the DM-3x radios only', () => {
    expect(getCapabilitiesForModel('UV5R-Mini')?.writesSettingsOnEveryWrite).toBe(true);
    expect(getCapabilitiesForModel('DM-32UV')?.writesSettingsOnEveryWrite).toBe(true);
    // Same driver and settings write as the DM-32.
    expect(getCapabilitiesForModel('DM-36')?.writesSettingsOnEveryWrite).toBe(true);
    for (const model of ['FT-65', 'DA-7X2', 'RT-950 Pro']) {
      expect(getCapabilitiesForModel(model)?.writesSettingsOnEveryWrite).toBeFalsy();
    }
  });
});

describe('cloning a UV5R-Mini (#206)', () => {
  const channels = [createDefaultChannel({ number: 1, name: 'Test', rxFrequency: 146.52 })];
  const settings = { radioSpecific: CONFIGURED } as unknown as RadioSettings;

  function upload(blockSize: number, writeBlock: (addr: number, data: Uint8Array) => Promise<void>) {
    const proto = new UV5RMiniProtocol();
    Object.assign(proto, { sessionMode: 'upload', connection: { uploadBlockSize: blockSize, writeBlock } });
    return proto;
  }

  it.each([64, 128])('sends unchanged settings in a write-only session with %i-byte blocks', async (size) => {
    const radioB = new Uint8Array(BAOFENG_MEM_TOTAL).fill(0x5a);
    writeUv5rMiniSettings(radioB, OUT_OF_BOX);
    const expected = radioB.slice();
    writeUv5rMiniSettings(expected, CONFIGURED);
    const addresses: number[] = [];
    const proto = upload(size, async (addr, data) => {
      addresses.push(addr);
      expect(data).toHaveLength(size);
      if (addr === 0x9000) {
        expect(data.subarray(0, 64)).toEqual(expected.subarray(0x8040, 0x8080));
        expect(data.subarray(64)).toEqual(new Uint8Array(size - 64).fill(0xff));
      }
    });
    proto.setMemoryImage(radioB);
    await proto.writeRadioSettings(settings, { changedFields: [] });
    expect(addresses).toEqual([]);
    await proto.writeChannels(channels);
    expect(addresses).toEqual([...Array.from({ length: 0x7d00 / size }, (_, i) => i * size), 0x9000]);
    expect(parseUv5rMiniSettings(proto.getMemoryImage()!)).toEqual(CONFIGURED);
    expect(proto.getMemoryImage()!.subarray(0x7d00)).toEqual(expected.subarray(0x7d00));
    expect(parseUv5rMiniSettings(radioB)).toEqual(OUT_OF_BOX);
    expect(radioB[0]).toBe(0x5a);
  });

  it('refuses settings without a complete read before any write', async () => {
    const writeBlock = vi.fn();
    const proto = upload(64, writeBlock);
    expect(() => proto.setMemoryImage(new Uint8Array(0x8040))).toThrow(/incomplete/i);
    await expect(proto.writeRadioSettings(settings)).rejects.toThrow(/read the UV5R-Mini/i);
    expect(writeBlock).not.toHaveBeenCalled();
  });

  it.each([0x7cc0, 0x9000])('does not claim success or advance the cache on a lost ACK at %i', async (failed) => {
    const baseline = new Uint8Array(BAOFENG_MEM_TOTAL);
    let lastAddress = -1;
    const proto = upload(64, async (addr) => {
      lastAddress = addr;
      if (addr === failed) throw new Error('ACK timeout');
    });
    proto.setMemoryImage(baseline);
    await proto.writeRadioSettings(settings, { changedFields: ['radioSpecific.beep'] });
    await expect(proto.writeChannels(channels)).rejects.toThrow(
      failed === 0x9000 ? /acknowledged the channels.*settings.*ACK timeout/ : /^ACK timeout$/
    );
    expect(lastAddress).toBe(failed);
    expect(proto.getMemoryImage()).toBe(baseline);
    expect(baseline[UV5RMINI_SETTINGS_OFFSET]).toBe(0);
  });
});

describe('the write confirmation says the settings go out', () => {
  const base = {
    model: 'UV5R-Mini', channels: 148, zones: 0, scanLists: 0,
    droppedChannels: [], droppedZones: [], droppedScanLists: [],
  };

  it('with none edited', () => {
    const c = buildWriteConfirmation({ preview: null, integrity: [], warnings: [], summary: { ...base, settings: { labels: [], all: false, everyWrite: true } } });
    expect(c.settingsLine).toBe('Writes the settings as loaded, none changed.');
  });

  it('with some edited', () => {
    const c = buildWriteConfirmation({ preview: null, integrity: [], warnings: [], summary: { ...base, settings: { labels: ['Beep'], all: false, everyWrite: true } } });
    expect(c.settingsLine).toBe('Writes the settings, changing 1 setting: Beep.');
  });

  it('as before on a radio that only sends edits', () => {
    expect(buildWriteConfirmation({ preview: null, integrity: [], warnings: [], summary: { ...base, settings: { labels: [], all: false } } }).settingsLine).toBeNull();
    expect(
      buildWriteConfirmation({ preview: null, integrity: [], warnings: [], summary: { ...base, settings: { labels: ['Beep'], all: false } } }).settingsLine
    ).toBe('Changes 1 setting: Beep.');
  });
});
