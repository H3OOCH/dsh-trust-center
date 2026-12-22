import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collectSkillFiles, findLocalFileReferences } from '../src/skill-files.js'

test('finds relative local references and ignores remote URLs', () => {
  const refs = findLocalFileReferences([
    'Use `templates/report.md` and [the guide](./docs/guide.md).',
    'Do not follow https://example.com/templates/report.md or mailto:test@example.com.',
    'Duplicate `templates/report.md`.',
  ].join('\n'))
  assert.deepEqual(refs, ['templates/report.md', './docs/guide.md'])
})

test('collects referenced files inside the Skill directory with bounded nesting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-trust-center-files-'))
  try {
    mkdirSync(join(dir, 'templates', 'partials'), { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), 'Deliver with `templates/report.md`.\n', 'utf8')
    writeFileSync(join(dir, 'templates', 'report.md'), 'See [footer](partials/footer.md).\n', 'utf8')
    writeFileSync(join(dir, 'templates', 'partials', 'footer.md'), 'See [deep](deep.md).\n', 'utf8')
    writeFileSync(join(dir, 'templates', 'partials', 'deep.md'), 'This is outside the configured depth.\n', 'utf8')
    const result = await collectSkillFiles({
      entryPath: join(dir, 'SKILL.md'),
      content: 'Deliver with `templates/report.md`.',
      name: 'template-skill',
    })
    assert.equal(result.warnings.length, 0)
    assert.deepEqual(result.files.map((file) => file.path), [
      'templates/report.md',
      'templates/partials/footer.md',
    ])
    assert.ok(result.files.every((file) => file.content.length > 0 && file.sha256.length === 64))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('skips paths outside the Skill directory, absolute paths, binaries, and oversized files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-trust-center-files-'))
  const outside = mkdtempSync(join(tmpdir(), 'dsh-trust-center-outside-'))
  try {
    writeFileSync(join(dir, 'SKILL.md'), 'Use the listed files.\n', 'utf8')
    writeFileSync(join(outside, 'secret.md'), 'OUTSIDE_SECRET', 'utf8')
    mkdirSync(join(dir, 'files'), { recursive: true })
    writeFileSync(join(dir, 'files', 'binary.txt'), Buffer.from([0, 1, 2, 3]))
    writeFileSync(join(dir, 'files', 'big.md'), '0123456789', 'utf8')
    const result = await collectSkillFiles({
      entryPath: join(dir, 'SKILL.md'),
      content: [
        '`../secret.md`',
        `\`${join(outside, 'secret.md')}\``,
        '`files/binary.txt`',
        '`files/big.md`',
        '`files/missing.md`',
      ].join('\n'),
      maxFileBytes: 4,
    })
    assert.equal(result.files.length, 0)
    assert.ok(result.warnings.some((item) => item.code === 'skill-reference-outside-root'))
    assert.ok(result.warnings.some((item) => item.code === 'skill-reference-binary'))
    assert.ok(result.warnings.some((item) => item.code === 'skill-reference-too-large'))
    assert.ok(result.warnings.some((item) => item.code === 'skill-reference-unreadable'))
    assert.ok(result.warnings.every((item) => !item.message.includes('OUTSIDE_SECRET')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('does not follow symlinks', async (t) => {
  if (process.platform === 'win32') {
    t.skip('symlink creation needs privileges on Windows')
    return
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsh-trust-center-files-'))
  try {
    mkdirSync(join(dir, 'links'))
    writeFileSync(join(dir, 'SKILL.md'), 'Use the linked file.\n', 'utf8')
    writeFileSync(join(dir, 'target.md'), 'target', 'utf8')
    symlinkSync(join(dir, 'target.md'), join(dir, 'links', 'link.md'))
    const result = await collectSkillFiles({
      entryPath: join(dir, 'SKILL.md'),
      content: '`links/link.md`',
    })
    assert.equal(result.files.length, 0)
    assert.ok(result.warnings.some((item) => item.code === 'skill-reference-symlink'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reports a missing entry path only when the Skill actually references files', async () => {
  const empty = await collectSkillFiles({ content: 'No local files here.' })
  assert.equal(empty.warnings.length, 0)
  const missing = await collectSkillFiles({ content: '`templates/report.md`' })
  assert.ok(missing.warnings.some((item) => item.code === 'skill-path-unavailable'))
})
