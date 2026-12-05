import { component$ } from '@builder.io/qwik'

import { libraryDestinationHref, type ArtistCredit } from '~/services/library-destination'

import MetadataLink from './MetadataLink'

export const ArtistCredits = component$<{
  credits: readonly ArtistCredit[]
  class?: string
  fallback?: string
}>((props) => (
  <span class={props.class}>
    {props.credits.map((credit, index) => (
      <span key={`${index}:${credit.destination ? libraryDestinationHref(credit.destination) : credit.name}`}>
        {index > 0 && ', '}
        {credit.destination ? (
          <MetadataLink destination={credit.destination} title={`Open ${credit.name}`}>
            {credit.name}
          </MetadataLink>
        ) : (
          credit.name || props.fallback || 'Unknown artist'
        )}
      </span>
    ))}
  </span>
))
