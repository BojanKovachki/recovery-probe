import { test } from 'node:test'
import assert from 'node:assert/strict'
import { label } from '../src/labels.js'

test('a label drops the spaces around it', () => {
  assert.equal(label(' Items '), 'Items')
})
