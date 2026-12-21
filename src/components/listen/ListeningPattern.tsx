import { component$, useComputed$, useSignal } from '@builder.io/qwik'

import { calendarDay, formatDay, listeningTime } from '~/services/listening'

const weekdays = Array.from({ length: 7 }, (_, i) => formatDay(20240101 + i, { weekday: 'short' }))
const times = Array.from({ length: 24 }, (_, hour) => {
  const date = calendarDay(20240101)
  date.setHours(hour)
  return date.toLocaleTimeString(undefined, { hour: 'numeric' })
})

export const ListeningPattern = component$<{ hours: number[]; device?: string }>((props) => {
  const cursor = useSignal<number>()
  const peak = useComputed$(() => Math.max(...props.hours))
  const active = cursor.value ?? props.hours.indexOf(peak.value)
  const describe = (index: number) =>
    weekdays[Math.floor(index / 24)] + ' · ' + times[index % 24] + ' · ' + listeningTime(props.hours[index])
  return (
    <section class="listening-pattern" aria-label="When you listen">
      <div class="listening-caption">
        <h2>When you listen{props.device && ' on this ' + props.device}</h2>
        <span>
          {cursor.value == null ? 'Peak hour · ' : ''}
          {describe(active)}
        </span>
      </div>
      <table
        aria-label="Listening time by weekday and start hour"
        onMouseLeave$={() => (cursor.value = undefined)}
        onMouseOver$={(event) => {
          const cell = (event.target as HTMLElement).closest<HTMLTableCellElement>('tbody td')
          if (cell) cursor.value = (cell.parentElement as HTMLTableRowElement).sectionRowIndex * 24 + cell.cellIndex - 1
        }}
      >
        <thead>
          <tr>
            <td />
            {times.map((time, i) => (
              <th key={i} scope="col">
                <span class={i % 6 === 0 ? '' : 'sr-only'}>{time}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {weekdays.map((weekday, i) => (
            <tr key={weekday}>
              <th scope="row">{weekday}</th>
              {props.hours.slice(i * 24, i * 24 + 24).map((ms, j) => (
                <td key={j}>
                  <span class="sr-only">{listeningTime(ms)}</span>
                  <i aria-hidden="true" style={{ opacity: Math.sqrt(ms / peak.value) }} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  )
})
