import { component$, useComputed$, useSignal, useStore, useVisibleTask$, type QRL, type Signal } from '@builder.io/qwik'

import { listLibraryRoots, type LibraryRoot } from '~/services/library-refresh'
import {
  defaultSmartRuleDraft,
  SMART_RULE_FIELDS,
  SMART_MAX_RULES,
  SMART_MAX_RESULTS,
  smartRuleInputBounds,
  SMART_SORT_OPTIONS,
  smartRuleNeedsValue,
  smartRuleOperators,
  type SmartPlaylistDraft,
  type SmartRuleDraft,
  type SmartRuleField,
} from '~/services/smart-playlist-editor'

const RuleValue = component$(
  ({ rule, index, roots }: { rule: SmartRuleDraft; index: number; roots: LibraryRoot[] }) => {
    const label = 'Rule ' + (index + 1) + ' value'
    const field = rule.field
    if (field === 'availability' || field === 'favorite' || field === 'root') {
      const choices =
        field === 'availability'
          ? [
              ['available', 'Available'],
              ['unavailable', 'Unavailable'],
            ]
          : field === 'favorite'
            ? [
                ['0', 'Not rated'],
                ['1', 'Favorite'],
                ['2', 'Loved'],
              ]
            : [
                ['0', 'Imported tracks'],
                ...roots.map((root) => [String(root.id), root.path + (root.enabled ? '' : ' (offline)')]),
              ]
      if (field === 'root' && !choices.some(([id]) => id === rule.value))
        choices.push([rule.value, 'Library root #' + rule.value])
      return (
        <select
          class="app-form-control"
          aria-label={label}
          value={rule.value}
          onChange$={(_, control) => (rule.value = control.value)}
        >
          {choices.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      )
    }
    const numeric = smartRuleInputBounds(field)
    const date = field === 'date_added' || field === 'last_played'
    const unit = field === 'duration_ms' ? 'seconds' : field === 'sample_rate' ? 'Hz' : ''
    const hint =
      field === 'text' ? 'Title, artist or album' : SMART_RULE_FIELDS.find((option) => option.value === field)?.label
    return (
      <label class="smart-rule-value">
        <span class="sr-only">
          {label}
          {unit && ' in ' + unit}
        </span>
        <input
          class="app-form-control"
          type={numeric ? 'number' : date ? 'date' : 'text'}
          {...numeric}
          maxLength={numeric || date ? undefined : 1024}
          placeholder={numeric || date ? undefined : hint}
          value={rule.value}
          onInput$={(_, control) => (rule.value = control.value)}
        />
        {unit && <span aria-hidden="true">{unit}</span>}
      </label>
    )
  }
)

export const SmartPlaylistRules = component$(
  (props: {
    draft: SmartPlaylistDraft
    name: Signal<string>
    formId: string
    busy: boolean
    onSave$: QRL<() => void>
  }) => {
    const draft = props.draft
    const nameInput = useSignal<HTMLInputElement>()
    const ruleList = useSignal<HTMLDivElement>()
    const focusRule = useSignal<number>()
    const roots = useStore<{ items: LibraryRoot[]; loaded: boolean; error: boolean; retry: number }>({
      items: [],
      loaded: false,
      error: false,
      retry: 0,
    })
    const needsRoots = useComputed$(() => draft.rules.some((rule) => rule.field === 'root'))
    useVisibleTask$(() => nameInput.value?.focus({ preventScroll: true }))
    useVisibleTask$(({ track }) => {
      const index = track(() => focusRule.value)
      if (index === undefined) return
      ruleList.value?.querySelector<HTMLSelectElement>('[data-rule-index="' + index + '"]')?.focus()
      focusRule.value = undefined
    })
    useVisibleTask$(({ track, cleanup }) => {
      const needed = track(() => needsRoots.value)
      track(() => roots.retry)
      if (!needed || roots.loaded) return
      let active = true
      roots.error = false
      void listLibraryRoots()
        .then((items) => {
          if (active) {
            roots.items = items
            roots.loaded = true
          }
        })
        .catch(() => {
          if (active) roots.error = true
        })
      cleanup(() => {
        active = false
      })
    })
    const order = SMART_SORT_OPTIONS.find((option) => option.value === draft.sort)?.label
    return (
      <form
        id={props.formId}
        class="smart-rules"
        aria-label="Smart playlist rules"
        preventdefault:submit
        onSubmit$={props.onSave$}
      >
        <fieldset class="smart-fields" disabled={props.busy}>
          <legend class="sr-only">Playlist definition</legend>
          <label class="smart-name">
            <span>Playlist name</span>
            <input
              ref={nameInput}
              class="app-form-control"
              bind:value={props.name}
              maxLength={200}
              required
              autoComplete="off"
            />
          </label>
          <div class="smart-rule-tools">
            <label>
              Match
              <select
                class="app-form-control"
                aria-label="Match rules"
                value={draft.matchMode}
                onChange$={(_, input) => (draft.matchMode = input.value as SmartPlaylistDraft['matchMode'])}
              >
                <option value="all">All rules</option>
                <option value="any">Any rule</option>
              </select>
            </label>
            <button
              class="smart-action"
              type="button"
              disabled={draft.rules.length >= SMART_MAX_RULES}
              onClick$={() => {
                const next = draft.rules.length
                if (next >= SMART_MAX_RULES) return
                draft.rules.push(defaultSmartRuleDraft('artist'))
                focusRule.value = next
              }}
            >
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                aria-hidden="true"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
              >
                <path d="M8 3v10M3 8h10" />
              </svg>
              Add rule
            </button>
          </div>
          <div class="smart-rule-list" ref={ruleList}>
            {draft.rules.map((rule, index) => {
              const operators = smartRuleOperators(rule.field)
              const hasValue = smartRuleNeedsValue(rule)
              return (
                <div
                  class="smart-rule"
                  key={index}
                  data-no-operator={!operators.length || undefined}
                  data-no-value={!hasValue || undefined}
                >
                  <select
                    class="app-form-control"
                    data-rule-index={index}
                    aria-label={'Rule ' + (index + 1) + ' field'}
                    value={rule.field}
                    onChange$={(_, input) =>
                      (draft.rules[index] = defaultSmartRuleDraft(input.value as SmartRuleField))
                    }
                  >
                    {SMART_RULE_FIELDS.map(({ label, value }) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                  {!!operators.length && (
                    <select
                      class="app-form-control smart-operator"
                      aria-label={'Rule ' + (index + 1) + ' operator'}
                      value={rule.operator}
                      onChange$={(_, input) => {
                        rule.operator = input.value
                        if (!smartRuleNeedsValue(rule)) rule.value = ''
                      }}
                    >
                      {operators.map(({ label, value }) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  )}
                  {hasValue && <RuleValue key={rule.field} rule={rule} index={index} roots={roots.items} />}
                  <button
                    class="smart-action smart-remove"
                    type="button"
                    aria-label={'Remove rule ' + (index + 1)}
                    title="Remove rule"
                    disabled={draft.rules.length === 1}
                    onClick$={() => {
                      if (draft.rules.length <= 1) return
                      draft.rules.splice(index, 1)
                      focusRule.value = Math.min(index, draft.rules.length - 1)
                    }}
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 16 16"
                      aria-hidden="true"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="1.5"
                      stroke-linecap="round"
                    >
                      <path d="m4 4 8 8m0-8-8 8" />
                    </svg>
                  </button>
                </div>
              )
            })}
          </div>
          {needsRoots.value && roots.error && (
            <p class="smart-message" role="alert">
              Couldn’t load library folders.{' '}
              <button class="smart-action" type="button" onClick$={() => roots.retry++}>
                Retry
              </button>
            </p>
          )}
          <details class="smart-order">
            <summary>
              Order and limit{' '}
              <span>
                {draft.sort === 'default' ? 'Library order' : order}
                {draft.direction === 'desc' ? ', descending' : ''} · {draft.resultLimit || '—'}{' '}
                {draft.resultLimit === '1' ? 'track' : 'tracks'}
              </span>
            </summary>
            <div>
              <label>
                Sort by
                <select
                  class="app-form-control"
                  value={draft.sort}
                  onChange$={(_, input) => (draft.sort = input.value as SmartPlaylistDraft['sort'])}
                >
                  {SMART_SORT_OPTIONS.map(({ label, value }) => (
                    <option key={value} value={value}>
                      {value === 'default' ? 'Library order' : label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Direction
                <select
                  class="app-form-control"
                  value={draft.direction}
                  onChange$={(_, input) => (draft.direction = input.value as SmartPlaylistDraft['direction'])}
                >
                  <option value="asc">Ascending</option>
                  <option value="desc">Descending</option>
                </select>
              </label>
              <label>
                Track limit
                <input
                  class="app-form-control"
                  type="number"
                  min={1}
                  max={SMART_MAX_RESULTS}
                  step={1}
                  value={draft.resultLimit}
                  onInput$={(_, input) => (draft.resultLimit = input.value)}
                />
              </label>
            </div>
          </details>
        </fieldset>
      </form>
    )
  }
)
