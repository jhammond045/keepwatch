import { describe, expect, test } from 'bun:test';
import type { ModemChannel, ModemView } from '@keepwatch/shared';
import { channelDetail, channelName, channelReading, modemFacts } from './modem';

const channel = (patch: Partial<ModemChannel>): ModemChannel => ({
  id: 'down:1',
  direction: 'down',
  type: 'sc-qam',
  channel: '1',
  status: 'ok',
  ...patch,
});

const view: ModemView = {
  driver: 'hitron',
  channels: [
    channel({ powerDbmv: 4.4, snrDb: 40.366, frequencyHz: 261_000_000, modulation: '256QAM' }),
    channel({ id: 'down:5', channel: '5', powerDbmv: -1.2, snrDb: 38 }),
    channel({ id: 'ofdm:0', type: 'ofdm', channel: '0', powerDbmv: 5.9, snrDb: 30 }),
    channel({ id: 'up:1', direction: 'up', channel: '1', powerDbmv: 39.271 }),
  ],
  provisioning: [
    { step: 'Ranging', value: 'Success', ok: true },
    { step: 'Network access', value: 'Denied', ok: false },
  ],
  link: 'Up · 1000Mbps Full',
  lost: [],
  uncorrectedPerMin: 0.25,
  correctedPerMin: 621_600,
};

describe('modem', () => {
  test('names and readings', () => {
    expect(channelName(view.channels[2] as ModemChannel)).toBe('OFDM 0');
    expect(channelName(view.channels[3] as ModemChannel)).toBe('Up 1');
    expect(channelReading(view.channels[0] as ModemChannel)).toBe('+4.4 dBmV · 40.4 dB');
    expect(channelDetail(view.channels[0] as ModemChannel)).toBe('261 MHz · 256QAM');
  });

  test('facts summarize power, SNR from SC-QAM only, errors and failed steps', () => {
    expect(Object.fromEntries(modemFacts(view))).toEqual({
      Down: '3 · -1.2 to +5.9 dBmV',
      'Lowest SNR': '38 dB',
      Up: '1 · +39.3 dBmV',
      Errors: '0.3/min · 621.6K/min fixed',
      Link: 'Up · 1000Mbps Full',
      Provisioning: 'Network access: Denied',
    });
  });
});
