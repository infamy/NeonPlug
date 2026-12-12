import type { Channel } from '../../models/Channel';
import type { RadioBandLimits, RadioCapabilities } from '../../types/radioCapabilities';
import { DEFAULT_BAND_LIMITS } from '../../types/radioCapabilities';

/** RX range where TX is not used (aviation/FM receive-only). TX bytes stored as 0xFF on radio. */
export const NO_TX_BAND_RX_MIN_MHZ = 87;
export const NO_TX_BAND_RX_MAX_MHZ = 136;

/** Display value for "no TX" (0xFF on radio). */
export const NO_TX_FREQUENCY = 1666.666;

/** True if txFrequency is the sentinel for "no TX". */
export function isNoTxFrequency(txFrequency: number): boolean {
  return txFrequency >= 1666 && txFrequency < 1667;
}

/** True if RX is in the band where we use 0xFF for TX (87–136 MHz, aviation/FM receive-only). */
export function isRxInNoTxBand(rxFrequency: number): boolean {
  return rxFrequency >= NO_TX_BAND_RX_MIN_MHZ && rxFrequency < NO_TX_BAND_RX_MAX_MHZ;
}

/**
 * Check if a frequency is in the supported ranges.
 * When limits is provided (e.g. from getCapabilitiesForModel), uses those; otherwise uses default ranges.
 */
export function isValidFrequencyRange(frequency: number, limits?: RadioBandLimits | null): boolean {
  const resolved = limits ?? DEFAULT_BAND_LIMITS;
  const isVHF = frequency >= resolved.vhfMin && frequency <= resolved.vhfMax;
  // VHF-only radios (e.g. FT-25R, FT-4VR) have no UHF band at all.
  const isUHF = resolved.uhfMin != null && resolved.uhfMax != null &&
    frequency >= resolved.uhfMin && frequency <= resolved.uhfMax;
  return isVHF || isUHF;
}

/**
 * True if the channel's TX is blank (NO_TX_FREQUENCY) where the radio can hold one: in
 * 87–136 MHz on any radio, and in any band on a radio with `blankTxAnyBand`.
 */
export function hasBlankTx(channel: Pick<Channel, 'rxFrequency' | 'txFrequency'>, blankTxAnyBand?: boolean): boolean {
  return isNoTxFrequency(channel.txFrequency) && (blankTxAnyBand === true || isRxInNoTxBand(channel.rxFrequency));
}

export type ChannelTxOptions = Pick<RadioCapabilities, 'blankTxAnyBand' | 'forbidTxBlanksFrequency'>;

/** Whether the radio stores no TX frequency, so only RX needs a band check. */
export function isChannelTxOmitted(channel: Channel, options?: ChannelTxOptions): boolean {
  return (options?.forbidTxBlanksFrequency === true && channel.forbidTx) ||
    ((options?.blankTxAnyBand === true || channel.forbidTx) && hasBlankTx(channel, options?.blankTxAnyBand));
}

/**
 * Check if a channel's frequencies are within supported ranges.
 * When limits is provided (e.g. from getCapabilitiesForModel(radioInfo?.model)?.bandLimits), uses those.
 * When the radio stores no TX frequency, only RX is checked.
 */
export function isValidChannelFrequency(
  channel: Channel,
  limits?: RadioBandLimits | null,
  options?: ChannelTxOptions
): boolean {
  if (channel.rxFrequency <= 0) return false;
  if (isChannelTxOmitted(channel, options)) {
    return isValidFrequencyRange(channel.rxFrequency, limits);
  }
  if (channel.txFrequency <= 0) return false;
  return isValidFrequencyRange(channel.rxFrequency, limits) &&
         isValidFrequencyRange(channel.txFrequency, limits);
}

/**
 * Whether a write keeps a channel. Normally that is isValidChannelFrequency. With out-of-band
 * frequencies on (the hidden switch in About, for radios with modified firmware), the band
 * check is skipped and only what the channel encoding can hold is kept: above 0 and below
 * 1000 MHz, the most the DM-32's eight BCD digits store. A blank TX stays blank.
 */
export function isWritableChannelFrequency(
  channel: Channel,
  limits: RadioBandLimits | null | undefined,
  options: ChannelTxOptions & { outOfBand?: boolean }
): boolean {
  if (!options.outOfBand) return isValidChannelFrequency(channel, limits, options);
  const storable = (mhz: number) => mhz > 0 && mhz < 1000;
  return storable(channel.rxFrequency) &&
    (isNoTxFrequency(channel.txFrequency) || isChannelTxOmitted(channel, options) || storable(channel.txFrequency));
}

/** Band limits from radio capabilities (e.g. getCapabilitiesForModel(radioInfo?.model)?.bandLimits). */
export function isValidFrequency(frequency: number, bandLimits?: RadioBandLimits | null): boolean {
  if (frequency <= 0) return false;
  if (!bandLimits) return true;
  return isValidFrequencyRange(frequency, bandLimits);
}

/** Band limits from radio capabilities. */
export function getFrequencyBand(frequency: number, bandLimits?: RadioBandLimits | null): 'VHF' | 'UHF' | 'Unknown' {
  if (!bandLimits) return 'Unknown';
  if (frequency >= bandLimits.vhfMin && frequency <= bandLimits.vhfMax) return 'VHF';
  if (bandLimits.uhfMin != null && bandLimits.uhfMax != null &&
      frequency >= bandLimits.uhfMin && frequency <= bandLimits.uhfMax) return 'UHF';
  return 'Unknown';
}

