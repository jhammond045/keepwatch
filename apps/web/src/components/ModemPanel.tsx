import type { ModemView, Series } from '@keepwatch/shared';
import { statusToTone } from '../lib/format';
import { historyWindow } from '../lib/historyWindow';
import { channelDetail, channelName, channelReading, modemFacts } from '../lib/modem';
import { PagedList } from './PagedList';
import type { RingTone } from './Ring';
import { StatusIcon } from './Ring';
import { Trend } from './Trend';

function Chart({ title, series, tone }: { title: string; series?: Series; tone: RingTone }) {
  const chart = historyWindow(series);
  return (
    <section className="kw-panel kw-host-metric">
      <h2>{title}</h2>
      {chart?.values.length ? (
        <Trend values={chart.values} tone={tone} width={330} height={125} dot={false} />
      ) : (
        <span className="kw-no-series">No history yet</span>
      )}
      {chart && <small>{chart.label}</small>}
    </section>
  );
}

/** Cable modem signal: a few facts, 24 h trends and the channel list. */
export function ModemPanel({ modem }: { modem: ModemView }) {
  return (
    <>
      <div className="kw-metric-row">
        <Chart title="Errors/min" series={modem.history?.uncorrectedPerMin} tone="crit" />
        <Chart title="Lowest SNR" series={modem.history?.snrMin} tone="ok" />
        <Chart title="Lowest power" series={modem.history?.powerMin} tone="sky" />
      </div>
      <div className="kw-split">
        <section className="kw-panel">
          <h2>Signal</h2>
          <dl className="kw-facts">
            {modemFacts(modem).map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
        </section>
        <section className="kw-panel">
          <h2>Channels</h2>
          <PagedList
            items={modem.channels}
            label="channels"
            size={10}
            search={{
              placeholder: 'Channel or modulation',
              text: (c) => [channelName(c), c.modulation, c.status].join(' '),
            }}
          >
            {(page) =>
              page.map((c) => (
                <div className="kw-list-row" key={c.id}>
                  <StatusIcon tone={statusToTone(c.status)} />
                  <span>
                    <b>{channelName(c)}</b>
                    <small>{channelDetail(c)}</small>
                  </span>
                  <small className="kw-muted">{channelReading(c)}</small>
                </div>
              ))
            }
          </PagedList>
        </section>
      </div>
    </>
  );
}
