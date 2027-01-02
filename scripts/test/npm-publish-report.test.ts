import { expect, test } from 'bun:test'
import { buildPublishReport } from '../npm-publish-report.js'

test('publisher identity alone does not establish package provenance', () => {
  const publisher = { _npmUser: { trustedPublisher: { id: 'github' } } }
  expect(buildPublishReport('pkg', '1.0.0', publisher).hasProvenance).toBe(false)
  const signed = { dist: { attestations: { provenance: {} } } }
  expect(buildPublishReport('pkg', '1.0.0', signed).hasProvenance).toBe(true)
})
