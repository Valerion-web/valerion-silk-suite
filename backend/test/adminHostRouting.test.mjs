import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const appSource = await readFile(new URL('../../src/App.tsx', import.meta.url), 'utf8')

test('admin hostname redirects paths outside the admin route subtree', () => {
  assert.match(appSource, /window\.location\.hostname === "admin\.haston\.in"/)
  assert.match(appSource, /const isAdminRoutePath = pathname === "\/admin" \|\| pathname\.startsWith\("\/admin\/"\)/)
  assert.match(appSource, /if \(isAdminHost && !isAdminRoutePath\)\s*\{\s*return <Navigate to="\/admin\/login" replace \/>;\s*\}/)
  assert.ok(appSource.indexOf('if (isAdminHost && !isAdminRoutePath)') < appSource.indexOf('<Navbar />'))
})
