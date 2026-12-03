import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test, type TestContext } from 'node:test';
import {
  parseSkillMarkdown,
  validateSkillDirectory,
} from '../src/runtime/skill/index.ts';

const execFileAsync = promisify(execFile);

function skill(
  frontmatter: string,
  body = '# Instructions\n\nFollow the documented workflow.',
): string {
  return `---\n${frontmatter}\n---\n${body}`;
}

async function fixture(
  t: TestContext,
  name = 'pdf-processing',
): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'easy-agent-skill-'));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const directory = path.join(root, name);
  await fs.mkdir(directory);
  return directory;
}

test('解析规范SKILL.md并保留标准可选字段和Markdown正文', () => {
  const result = parseSkillMarkdown(
    skill(
      [
        'name: pdf-processing',
        'description: Extract PDF text and forms. Use when handling PDFs.',
        'license: Apache-2.0',
        'compatibility: Requires Python 3.14+',
        'metadata:',
        '  author: example-org',
        '  version: "1.0"',
      ].join('\n'),
    ),
    { expectedDirectoryName: 'pdf-processing' },
  );

  assert.equal(result.valid, true);
  assert.deepEqual(result.diagnostics, []);
  assert.deepEqual(result.skill?.manifest, {
    name: 'pdf-processing',
    description: 'Extract PDF text and forms. Use when handling PDFs.',
    license: 'Apache-2.0',
    compatibility: 'Requires Python 3.14+',
    metadata: { author: 'example-org', version: '1.0' },
  });
  assert.equal(
    result.skill?.instructions,
    '# Instructions\n\nFollow the documented workflow.',
  );
});

test('allowed-tools仅作为实验元数据保留且不授予权限', () => {
  const result = parseSkillMarkdown(
    skill(
      [
        'name: code-review',
        'description: Review code when a user requests feedback.',
        'allowed-tools: Bash(git:*) Read',
      ].join('\n'),
    ),
  );

  assert.equal(result.valid, true);
  assert.equal(result.skill?.manifest.allowedTools, 'Bash(git:*) Read');
  assert.deepEqual(
    result.diagnostics.map(({ code, severity }) => ({ code, severity })),
    [
      {
        code: 'allowed_tools_not_authoritative',
        severity: 'warning',
      },
    ],
  );
});

test('缺失字段、未知字段和错误字段类型返回结构化诊断', () => {
  const result = parseSkillMarkdown(
    skill(
      [
        'name: 123',
        'metadata:',
        '  nested:',
        '    value: invalid',
        'unexpected: true',
      ].join('\n'),
    ),
  );

  assert.equal(result.valid, false);
  assert.equal(result.skill, undefined);
  assert.deepEqual(
    new Set(result.diagnostics.map(({ code }) => code)),
    new Set(['unknown_field', 'invalid_field_type', 'missing_field']),
  );
  assert.ok(
    result.diagnostics.every(({ message }) => !message.includes('123')),
  );
});

test('name强制标准字符、边界、单连字符及目录同名', () => {
  const valid64 = 'a'.repeat(64);
  assert.equal(
    parseSkillMarkdown(skill(`name: ${valid64}\ndescription: valid`), {
      expectedDirectoryName: valid64,
    }).valid,
    true,
  );

  for (const name of [
    'PDF-processing',
    '-pdf',
    'pdf-',
    'pdf--processing',
    'pdf_processing',
    'écriture',
    'a'.repeat(65),
  ]) {
    const result = parseSkillMarkdown(
      skill(`name: ${name}\ndescription: invalid name`),
    );
    assert.equal(result.valid, false, name);
    assert.ok(
      result.diagnostics.some(
        ({ code }) => code === 'invalid_name' || code === 'field_too_long',
      ),
      name,
    );
  }

  const mismatch = parseSkillMarkdown(
    skill('name: pdf-processing\ndescription: valid'),
    { expectedDirectoryName: 'other-name' },
  );
  assert.equal(mismatch.valid, false);
  assert.ok(
    mismatch.diagnostics.some(({ code }) => code === 'name_directory_mismatch'),
  );
});

test('description和compatibility执行规范长度与非空约束', () => {
  assert.equal(
    parseSkillMarkdown(skill(`name: valid\ndescription: ${'a'.repeat(1024)}`))
      .valid,
    true,
  );
  assert.equal(
    parseSkillMarkdown(skill(`name: invalid\ndescription: ${'a'.repeat(1025)}`))
      .diagnostics[0]?.code,
    'field_too_long',
  );
  assert.equal(
    parseSkillMarkdown(skill('name: invalid\ndescription: ""')).diagnostics[0]
      ?.code,
    'invalid_field_type',
  );
  const compatibility = parseSkillMarkdown(
    skill(
      `name: invalid\ndescription: valid\ncompatibility: ${'a'.repeat(501)}`,
    ),
  );
  assert.ok(
    compatibility.diagnostics.some(
      ({ code, field }) =>
        code === 'field_too_long' && field === 'compatibility',
    ),
  );
});

test('拒绝缺失或未闭合Frontmatter、重复键和非法YAML', () => {
  assert.equal(
    parseSkillMarkdown('# no frontmatter').diagnostics[0]?.code,
    'missing_frontmatter',
  );
  assert.equal(
    parseSkillMarkdown('---\nname: open').diagnostics[0]?.code,
    'unclosed_frontmatter',
  );
  assert.equal(
    parseSkillMarkdown(
      skill('name: first\nname: second\ndescription: duplicate'),
    ).diagnostics[0]?.code,
    'invalid_yaml',
  );
  assert.equal(
    parseSkillMarkdown(skill('name: [broken\ndescription: invalid yaml'))
      .diagnostics[0]?.code,
    'invalid_yaml',
  );
});

test('拒绝YAML alias、过深结构、NUL和超出容量的输入', () => {
  assert.equal(
    parseSkillMarkdown(
      skill(
        'name: alias\ndescription: &description valid\nlicense: *description',
      ),
    ).diagnostics[0]?.code,
    'yaml_alias_not_allowed',
  );
  assert.equal(
    parseSkillMarkdown(
      skill(
        'name: deep\ndescription: valid\nmetadata:\n  a:\n    b:\n      c: value',
      ),
      { limits: { maxYamlDepth: 2 } },
    ).diagnostics[0]?.code,
    'yaml_depth_exceeded',
  );
  assert.equal(
    parseSkillMarkdown('---\nname: nul\0\n---').diagnostics[0]?.code,
    'invalid_content',
  );
  assert.equal(
    parseSkillMarkdown(skill('name: large\ndescription: valid'), {
      limits: { maxSkillFileBytes: 16 },
    }).diagnostics[0]?.code,
    'skill_file_too_large',
  );
  assert.equal(
    parseSkillMarkdown(skill('name: large\ndescription: valid'), {
      limits: { maxFrontmatterBytes: 16 },
    }).diagnostics[0]?.code,
    'frontmatter_too_large',
  );
});

test('目录验证安全读取SKILL.md并接受规范资源目录', async (t) => {
  const directory = await fixture(t);
  await fs.writeFile(
    path.join(directory, 'SKILL.md'),
    skill(
      'name: pdf-processing\ndescription: Process PDFs when document work is requested.',
    ),
  );
  await Promise.all(
    ['scripts', 'references', 'assets'].map((name) =>
      fs.mkdir(path.join(directory, name)),
    ),
  );

  const result = await validateSkillDirectory(directory);
  assert.equal(result.valid, true);
  assert.equal(result.skill?.manifest.name, 'pdf-processing');
});

test('目录验证拒绝缺失文件、目录名不匹配、链接和特殊资源路径', async (t) => {
  const missing = await fixture(t, 'missing');
  assert.equal(
    (await validateSkillDirectory(missing)).diagnostics[0]?.code,
    'skill_file_missing',
  );

  const mismatch = await fixture(t, 'wrong-directory');
  await fs.writeFile(
    path.join(mismatch, 'SKILL.md'),
    skill('name: actual-name\ndescription: mismatch'),
  );
  assert.ok(
    (await validateSkillDirectory(mismatch)).diagnostics.some(
      ({ code }) => code === 'name_directory_mismatch',
    ),
  );

  const linkedFile = await fixture(t, 'linked-file');
  const target = path.join(path.dirname(linkedFile), 'target.md');
  await fs.writeFile(target, skill('name: linked-file\ndescription: linked'));
  await fs.symlink(target, path.join(linkedFile, 'SKILL.md'));
  assert.equal(
    (await validateSkillDirectory(linkedFile)).diagnostics[0]?.code,
    'skill_file_unsafe',
  );

  const unsafeResource = await fixture(t, 'unsafe-resource');
  await fs.writeFile(
    path.join(unsafeResource, 'SKILL.md'),
    skill('name: unsafe-resource\ndescription: unsafe resources'),
  );
  await fs.writeFile(path.join(unsafeResource, 'scripts'), 'not a directory');
  assert.ok(
    (await validateSkillDirectory(unsafeResource)).diagnostics.some(
      ({ code }) => code === 'resource_directory_unsafe',
    ),
  );
});

test('目录读取拒绝无效UTF-8和超过读取限制的SKILL.md', async (t) => {
  const invalidUtf8 = await fixture(t, 'invalid-utf8');
  await fs.writeFile(
    path.join(invalidUtf8, 'SKILL.md'),
    Buffer.from([0xc3, 0x28]),
  );
  assert.equal(
    (await validateSkillDirectory(invalidUtf8)).diagnostics[0]?.code,
    'invalid_utf8',
  );

  const large = await fixture(t, 'large');
  await fs.writeFile(path.join(large, 'SKILL.md'), Buffer.alloc(33, 0x61));
  assert.equal(
    (
      await validateSkillDirectory(large, {
        limits: { maxSkillFileBytes: 32 },
      })
    ).diagnostics[0]?.code,
    'skill_file_too_large',
  );
});

test(
  '目录读取在打开前拒绝FIFO，不允许特殊文件阻塞Discovery',
  { skip: process.platform === 'win32', timeout: 2_000 },
  async (t) => {
    const directory = await fixture(t, 'fifo-skill');
    await execFileAsync('mkfifo', [path.join(directory, 'SKILL.md')]);
    const started = Date.now();
    const result = await validateSkillDirectory(directory);
    assert.equal(result.diagnostics[0]?.code, 'skill_file_unsafe');
    assert.ok(Date.now() - started < 1_000);
  },
);
