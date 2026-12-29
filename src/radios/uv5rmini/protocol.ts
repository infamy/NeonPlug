/**
 * UV5R-Mini protocol: implements RadioProtocol (Serial and BLE).
 */

import type { RadioInfo } from '../../types/radio';
import type { Channel, RadioSettings } from '../../models';
import type { Uv5rMiniSettings } from '../../types/uv5rMiniSettings';
import { BaseAnalogProtocol } from '../shared/BaseProtocols';
import { UV5RMiniSerialConnection, openUV5RMiniPort } from './serialConnection';
import { UV5RMiniBleConnection, requestUV5RMiniBleDevice } from './bleConnection';
import {
  BAOFENG_MEM_STARTS,
  BAOFENG_MEM_SIZES,
  BAOFENG_MEM_TOTAL,
  BAOFENG_BLOCK_SIZE,
  BAOFENG_CLONE_BLOCK_COUNT,
  BAOFENG_CHANNEL_COUNT,
  BAOFENG_CHANNEL_SIZE,
  BAOFENG_FW_VER_OFFSET,
} from './constants';
import { parseChannelsFromImage, writeChannelToImage, type Uv5rMiniChannelRaw } from './channelFormat';
import { uv5rMiniRawToChannel, channelToUv5rMiniRaw } from './channelMapping';
import { parseUv5rMiniSettings, writeUv5rMiniSettings, UV5RMINI_SETTINGS_OFFSET } from './settingsFormat';

const UV5RMINI_MODEL = 'UV5R-Mini';

type ConnectionLike = {
  /** Bytes per upload block: 0x40 over serial, 0x80 over Bluetooth. */
  readonly uploadBlockSize?: number;
  readBlock(addr: number): Promise<Uint8Array>;
  writeBlock(addr: number, block: Uint8Array): Promise<void>;
  handshakeUpload(): Promise<void>;
  disconnect(): Promise<void>;
};

export class UV5RMiniProtocol extends BaseAnalogProtocol {
  private connection: ConnectionLike | null = null;
  private port: import('./serialConnection').UV5RMiniSerialPort | null = null;
  // Upload sessions cannot read back a block to patch it. Stage settings
  // before writing any channels and send them in the same upload.
  readonly bufferedSettingsWrite = true;
  private pendingSettings: Uv5rMiniSettings | null = null;
  private cachedImage: Uint8Array | null = null;
  /** Which direction this session was opened in. A write session reads nothing. */
  private sessionMode: 'download' | 'upload' = 'download';

  getMemoryImage(): Uint8Array | null {
    return this.cachedImage;
  }

  setMemoryImage(image: Uint8Array): void {
    if (image.length !== BAOFENG_MEM_TOTAL) {
      throw new Error('Incomplete UV5R-Mini memory image. Read the radio again before writing.');
    }
    // Shared with the store. Only patch a private copy in writeChannels.
    this.cachedImage = image;
  }

  /** Parse firmware string from cached clone image (call after readChannels). Used to enrich radioInfo. */
  getFirmwareFromCache(): string {
    const img = this.cachedImage;
    if (!img || img.length <= BAOFENG_FW_VER_OFFSET) return '';
    const slice = img.subarray(BAOFENG_FW_VER_OFFSET);
    let end = 0;
    const maxLen = Math.min(24, slice.length);
    while (end < maxLen) {
      const b = slice[end];
      if (b === 0x00 || b === 0xff || b < 0x20 || b > 0x7e) break;
      end++;
    }
    return String.fromCharCode(...slice.subarray(0, end)).trim();
  }

  async connect(portOrOptions?: string | { forcePortSelection?: boolean; transport?: 'serial' | 'ble'; mode?: 'download' | 'upload' }): Promise<void> {
    const options =
      typeof portOrOptions === 'object' && portOrOptions != null ? portOrOptions : {};
    const forcePortSelection = options.forcePortSelection ?? false;
    const transport = options.transport ?? 'serial';
    this.sessionMode = options.mode === 'upload' ? 'upload' : 'download';

    if (transport === 'ble') {
      const device = await requestUV5RMiniBleDevice();
      const bleConn = new UV5RMiniBleConnection();
      await bleConn.connect(device, this.sessionMode);
      this.connection = bleConn;
      this.port = null;
    } else {
      this.port = await openUV5RMiniPort(forcePortSelection);
      const serialConn = new UV5RMiniSerialConnection();
      try {
        await serialConn.connect(this.port);
      } catch (err) {
        // The handshake failed with the port open and its streams locked, and
        // disconnect() has no connection to close. Closing only the port fails
        // while its streams are locked, so every later Read found the port
        // "busy" until the page was reloaded. Close the connection itself, as
        // the DA-7X2 does when its handshake fails.
        await serialConn.disconnect().catch(() => {});
        this.port = null;
        throw err;
      }
      this.connection = serialConn;
    }
  }

  async disconnect(): Promise<void> {
    this.cachedImage = null;
    this.pendingSettings = null;
    if (this.connection) {
      await this.connection.disconnect();
      this.connection = null;
    }
    if (this.port) {
      try {
        await this.port.close();
      } catch {
        /* ignore */
      }
      this.port = null;
    }
  }

  isConnected(): boolean {
    return this.connection != null;
  }

  async getRadioInfo(): Promise<RadioInfo> {
    let firmware = '';
    // Only a read session answers a read command. In a write session this would
    // sit until it timed out, and the block would never come.
    if (this.connection && this.sessionMode === 'download') {
      try {
        const blockAddr = Math.floor(BAOFENG_FW_VER_OFFSET / BAOFENG_BLOCK_SIZE) * BAOFENG_BLOCK_SIZE;
        const block = await this.connection.readBlock(blockAddr);
        const offsetInBlock = BAOFENG_FW_VER_OFFSET - blockAddr;
        const slice = block.subarray(offsetInBlock);
        let end = 0;
        const maxLen = Math.min(24, slice.length);
        while (end < maxLen) {
          const b = slice[end];
          if (b === 0x00 || b === 0xff || b < 0x20 || b > 0x7e) break;
          end++;
        }
        firmware = String.fromCharCode(...slice.subarray(0, end)).trim();
      } catch {
        /* ignore; firmware remains empty */
      }
    }
    return {
      model: UV5RMINI_MODEL,
      firmware,
      buildDate: '',
      maxContacts: 0,
      memoryLayout: { configStart: 0x0000, configEnd: 0x8240 - 1 },
    };
  }

  /** Full clone: read all blocks, build image, parse channels. */
  async readChannels(): Promise<Channel[]> {
    if (!this.connection) throw new Error('Not connected');
    const image = new Uint8Array(BAOFENG_MEM_TOTAL);
    let offset = 0;
    let blockIndex = 0;
    for (let r = 0; r < BAOFENG_MEM_STARTS.length; r++) {
      const start = BAOFENG_MEM_STARTS[r];
      const size = BAOFENG_MEM_SIZES[r];
      for (let i = 0; i < size; i += BAOFENG_BLOCK_SIZE) {
        const addr = start + i;
        const block = await this.connection.readBlock(addr);
        image.set(block, offset);
        offset += BAOFENG_BLOCK_SIZE;
        blockIndex++;
        if (this.onProgress && blockIndex % 20 === 0) {
          this.onProgress(
            (blockIndex / BAOFENG_CLONE_BLOCK_COUNT) * 100,
            `Reading block ${blockIndex}/${BAOFENG_CLONE_BLOCK_COUNT}`
          );
        }
      }
    }
    this.cachedImage = image;
    const channelRegion = image.subarray(0, BAOFENG_CHANNEL_COUNT * BAOFENG_CHANNEL_SIZE);
    const rawChannels = parseChannelsFromImage(channelRegion);
    // Exclude empty channels (raw[0] === 0xff) - UV5R-Mini has no channel counter in memory
    return rawChannels
      .filter((raw) => !raw.empty)
      .map((raw) => uv5rMiniRawToChannel(raw));
  }

  /** Write channels: build image from channels, then write blocks (upload handshake first). */
  async writeChannels(channels: Channel[]): Promise<void> {
    if (!this.connection) throw new Error('Not connected');

    const rawList: Uv5rMiniChannelRaw[] = channels
      .filter((c) => c.number >= 1 && c.number <= BAOFENG_CHANNEL_COUNT)
      .slice(0, BAOFENG_CHANNEL_COUNT)
      .map((c) => channelToUv5rMiniRaw(c));
    // Every channel not in the list is written as 0xff (the radio's empty
    // marker), so a write with no valid channels would erase every channel.
    // The app UI guards this; direct callers (libneonplug) reach this method
    // without that guard, so refuse before touching the radio.
    if (rawList.length === 0) {
      throw new Error(
        'Refusing to write: no valid channels in list — this would erase every channel on the radio.'
      );
    }

    // A session opened for writing is already in upload mode; this is for a
    // caller that connected without saying which direction it wanted.
    if (this.sessionMode !== 'upload') await this.connection.handshakeUpload();

    const blockSize = this.connection.uploadBlockSize ?? BAOFENG_BLOCK_SIZE;
    const channelBytes = BAOFENG_CHANNEL_COUNT * BAOFENG_CHANNEL_SIZE;
    const channelBlocks = Math.ceil(channelBytes / blockSize);
    const totalBlocks = channelBlocks + (this.pendingSettings ? 1 : 0);
    const image = this.cachedImage?.slice() ?? new Uint8Array(channelBlocks * blockSize);
    image.fill(0xff, 0, channelBlocks * blockSize);
    if (this.pendingSettings) writeUv5rMiniSettings(image, this.pendingSettings);
    for (let i = 0; i < rawList.length; i++) {
      const raw = rawList[i];
      const idx = raw.num - 1;
      if (idx >= 0 && idx < BAOFENG_CHANNEL_COUNT) {
        writeChannelToImage(image, idx, raw);
      }
    }

    let written = 0;
    for (let addr = 0; addr < channelBytes; addr += blockSize) {
      const block = image.subarray(addr, addr + blockSize);
      await this.connection.writeBlock(addr, block);
      written++;
      if (this.onProgress && written % 20 === 0) {
        this.onProgress((written / totalBlocks) * 100, `Writing block ${written}/${totalBlocks}`);
      }
    }

    if (this.pendingSettings) {
      // Image offset 0x8040 is the start of the second region, 0x9000
      // on the radio. Like CHIRP's UV5RMini._upload, pad the short region
      // on BLE with 0xff, never bytes from the next region (ANI).
      const settings = image.subarray(UV5RMINI_SETTINGS_OFFSET, UV5RMINI_SETTINGS_OFFSET + BAOFENG_MEM_SIZES[1]);
      let block = settings;
      if (blockSize > settings.length) {
        block = new Uint8Array(blockSize);
        block.set(settings);
        block.fill(0xff, settings.length);
      }
      this.onProgress?.((written / totalBlocks) * 100, 'Writing settings to radio...');
      try {
        await this.connection.writeBlock(BAOFENG_MEM_STARTS[1], block);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        throw new Error(`The radio acknowledged the channels, but the settings write was not confirmed: ${reason}`);
      }
      this.pendingSettings = null;
    }
    if (this.cachedImage) this.cachedImage = image;
  }

  override async readRadioSettings(): Promise<RadioSettings | null> {
    const image = this.cachedImage;
    if (!image || image.length < 0x8080) return null;
    const radioSpecific = parseUv5rMiniSettings(image);
    if (!radioSpecific) return null;
    return { radioSpecific } as unknown as RadioSettings;
  }

  override async writeRadioSettings(settings: RadioSettings, _options?: { changedFields?: string[] }): Promise<void> {
    const radioSpecific = settings.radioSpecific as Uv5rMiniSettings | undefined;
    if (!radioSpecific) throw new Error('Missing UV5R-Mini settings. Nothing was written.');
    if (!this.cachedImage) {
      throw new Error(
        'Save your edits, read the UV5R-Mini, then reopen your codeplug before writing. ' +
        'The settings need the original bytes from a radio read. Nothing was written.'
      );
    }
    this.pendingSettings = radioSpecific;
  }
}
