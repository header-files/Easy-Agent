import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { bootstrap, resolveConfig } from '../src/composition/index.ts';
import type {
  ModelClient,
  ModelRequest,
  ModelStreamEvent,
  ModelToolCall,
} from '../src/harness/contracts/model/index.ts';
import { ToolExecutionError } from '../src/harness/contracts/tool/index.ts';
import { ApprovalService } from '../src/runtime/approval/index.ts';
import {
  ContextBudgetError,
  DefaultContextManager,
  TEXT_ONLY_MODEL_CAPABILITIES,
} from '../src/runtime/context/index.ts';
import {
  openPersistenceRuntime,
  PersistenceBridge,
} from '../src/runtime/persistence/index.ts';
import {
  discoverSkills,
  createSkillTools,
  SkillGenerationError,
  SkillGenerationStore,
  SkillActivationError,
  SkillExecutionRuntime,
  SkillRegistry,
  SkillRegistryError,
} from '../src/runtime/skill/index.ts';
import {
  WorkspaceAccessCoordinator,
  WorkspaceManager,
} from '../src/runtime/workspace/index.ts';
import {
  DefaultToolRegistry,
  GuardedToolExecutor,
} from '../src/runtime/tool/index.ts';

async function temporary(t: TestContext, prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  return root;
}

async function writeSkill(
  root: string,
  name: string,
  instructions = 'Follow the immutable demo workflow.',
): Promise<string> {
  const directory = path.join(root, name);
  await fs.mkdir(path.join(directory, 'references'), { recursive: true });
  await fs.mkdir(path.join(directory, 'scripts'), { recursive: true });
  await fs.writeFile(
    path.join(directory, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Demo workflow for tests.\n---\n${instructions}\n`,
  );
  await fs.writeFile(
    path.join(directory, 'references', 'guide.txt'),
    'guide-v1',
  );
  await fs.writeFile(path.join(directory, 'scripts', 'run.sh'), 'echo safe\n');
  return directory;
}

test('Discovery只扫描明确根的直接子目录，并显式报告同范围重名', async (t) => {
  const first = await temporary(t, 'ea-skill-discovery-a-');
  const second = await temporary(t, 'ea-skill-discovery-b-');
  await writeSkill(first, 'demo');
  await writeSkill(second, 'demo');
  const nested = path.join(first, 'container');
  await fs.mkdir(nested);
  await writeSkill(nested, 'nested');

  const result = await discoverSkills([
    { scope: 'global', rootPath: first },
    { scope: 'global', rootPath: second },
  ]);
  assert.equal(
    result.skills.some((item) => item.skill?.manifest.name === 'nested'),
    false,
  );
  assert.equal(
    result.skills.filter((item) => item.skill?.manifest.name === 'demo').length,
    2,
  );
  assert.ok(
    result.skills
      .filter((item) => item.skill?.manifest.name === 'demo')
      .every((item) =>
        item.diagnostics.some((value) => value.code === 'name_conflict'),
      ),
  );
});

test('Generation内容定址、去重、不随源变化且校验损坏', async (t) => {
  const sourceRoot = await temporary(t, 'ea-skill-source-');
  const storeRoot = await temporary(t, 'ea-skill-generations-');
  const source = await writeSkill(sourceRoot, 'immutable');
  const store = new SkillGenerationStore(storeRoot);
  const first = await store.publish(source);
  const duplicate = await store.publish(source);
  assert.equal(first.generationId, duplicate.generationId);

  await fs.writeFile(path.join(source, 'references', 'guide.txt'), 'guide-v2');
  assert.equal(
    new TextDecoder().decode(
      await store.readFile(first.generationId, 'references/guide.txt'),
    ),
    'guide-v1',
  );
  const second = await store.publish(source);
  assert.notEqual(second.generationId, first.generationId);

  await fs.writeFile(
    path.join(storeRoot, first.digest, 'references', 'guide.txt'),
    'corrupt',
  );
  await assert.rejects(
    store.get(first.generationId),
    (error: unknown) =>
      error instanceof SkillGenerationError &&
      error.code === 'integrity_failed',
  );
});

test('Registry以确认摘要信任并持久化，绑定Lease在刷新后仍固定旧Generation', async (t) => {
  const data = await temporary(t, 'ea-skill-registry-');
  const sources = await temporary(t, 'ea-skill-registry-source-');
  const source = await writeSkill(sources, 'registry');
  const runtime = await openPersistenceRuntime(data);
  const persistence = new PersistenceBridge(runtime);
  const generations = new SkillGenerationStore(
    persistence.layout.skillGenerationsDir,
  );
  const registry = new SkillRegistry(persistence, generations);
  const discovered = await discoverSkills([
    { scope: 'global', rootPath: sources },
  ]);
  const candidate = discovered.skills[0]!;
  const digest = (await generations.inspectSource(source)).digest;
  await assert.rejects(
    registry.register(candidate, '0'.repeat(64)),
    (error: unknown) =>
      error instanceof SkillRegistryError &&
      error.code === 'trust_digest_mismatch',
  );
  const registered = await registry.register(candidate, digest);
  const oldLease = await registry.acquireBindings(
    [registered.registrationId],
    undefined,
  );

  await fs.writeFile(
    path.join(source, 'SKILL.md'),
    '---\nname: registry\ndescription: Demo workflow for tests.\n---\nNew instructions.\n',
  );
  const nextDigest = (await generations.inspectSource(source)).digest;
  const refreshed = await registry.refresh(
    registered.registrationId,
    nextDigest,
  );
  assert.notEqual(refreshed.generationId, registered.generationId);
  assert.equal(oldLease.bindings[0]?.generationId, registered.generationId);
  assert.equal(generations.activeLeaseCount(registered.generationId), 1);
  await oldLease.release();
  assert.equal(generations.activeLeaseCount(registered.generationId), 0);
  await fs.rm(source, { recursive: true, force: true });
  await assert.rejects(
    registry.acquireBindings([registered.registrationId], undefined),
    (error: unknown) =>
      error instanceof SkillRegistryError && error.code === 'source_missing',
  );
  await persistence.dispose();

  const reopened = new PersistenceBridge(await openPersistenceRuntime(data));
  const restored = new SkillRegistry(
    reopened,
    new SkillGenerationStore(reopened.layout.skillGenerationsDir),
  );
  assert.equal(
    restored.get(registered.registrationId)?.generationId,
    refreshed.generationId,
  );
  await restored.verifyPublishedGenerations();
  await reopened.dispose();
});

test('Skill Lease与Refresh、Disable、Remove并发时固定Generation且阻止新绑定', async (t) => {
  const data = await temporary(t, 'ea-skill-lease-race-');
  const sources = await temporary(t, 'ea-skill-lease-race-source-');
  const source = await writeSkill(sources, 'lease-race');
  const persistence = new PersistenceBridge(await openPersistenceRuntime(data));
  const generations = new SkillGenerationStore(
    persistence.layout.skillGenerationsDir,
  );
  const registry = new SkillRegistry(persistence, generations);
  const candidate = (
    await discoverSkills([{ scope: 'global', rootPath: sources }])
  ).skills[0]!;
  const registered = await registry.register(
    candidate,
    (await generations.inspectSource(source)).digest,
  );

  const acquiringOld = registry.acquireBindings(
    [registered.registrationId],
    undefined,
  );
  const disabling = registry.disable(registered.registrationId);
  const oldLease = await acquiringOld;
  await disabling;
  assert.equal(oldLease.bindings[0]?.generationId, registered.generationId);
  await assert.rejects(
    registry.acquireBindings([registered.registrationId], undefined),
    (error: unknown) =>
      error instanceof SkillRegistryError && error.code === 'disabled',
  );
  await registry.enable(registered.registrationId);

  await fs.writeFile(
    path.join(source, 'SKILL.md'),
    '---\nname: lease-race\ndescription: Demo workflow for tests.\n---\nrefreshed instructions\n',
  );
  const refreshing = registry.refresh(
    registered.registrationId,
    (await generations.inspectSource(source)).digest,
  );
  const acquiringNew = registry.acquireBindings(
    [registered.registrationId],
    undefined,
  );
  const refreshed = await refreshing;
  const newLease = await acquiringNew;
  assert.equal(oldLease.bindings[0]?.generationId, registered.generationId);
  assert.equal(newLease.bindings[0]?.generationId, refreshed.generationId);

  const acquiringBeforeRemove = registry.acquireBindings(
    [registered.registrationId],
    undefined,
  );
  const removing = registry.remove(registered.registrationId);
  const removalLease = await acquiringBeforeRemove;
  await removing;
  await assert.rejects(
    registry.acquireBindings([registered.registrationId], undefined),
    (error: unknown) =>
      error instanceof SkillRegistryError && error.code === 'not_found',
  );
  assert.match(
    new TextDecoder().decode(
      await generations.readFile(
        oldLease.bindings[0]!.generationId,
        'SKILL.md',
      ),
    ),
    /immutable demo workflow/,
  );
  assert.equal(removalLease.bindings[0]?.generationId, refreshed.generationId);
  await oldLease.release();
  await newLease.release();
  await removalLease.release();
  await persistence.dispose();
});

test('Skill Registry在COMMITTED后Projection刷新失败时重放或冻结绑定', async (t) => {
  const data = await temporary(t, 'ea-skill-refresh-failure-');
  const sources = await temporary(t, 'ea-skill-refresh-failure-source-');
  const source = await writeSkill(sources, 'refresh-failure');
  const persistence = new PersistenceBridge(await openPersistenceRuntime(data));
  const generations = new SkillGenerationStore(
    persistence.layout.skillGenerationsDir,
  );
  const registry = new SkillRegistry(persistence, generations);
  const candidate = (
    await discoverSkills([{ scope: 'global', rootPath: sources }])
  ).skills[0]!;
  const registered = await registry.register(
    candidate,
    (await generations.inspectSource(source)).digest,
  );

  persistence.failNextProjectionRefresh(2);
  await assert.rejects(
    registry.disable(registered.registrationId),
    (error: unknown) =>
      error instanceof SkillRegistryError &&
      error.code === 'persistence_failed',
  );
  assert.throws(
    () => registry.get(registered.registrationId),
    (error: unknown) =>
      error instanceof SkillRegistryError &&
      error.code === 'persistence_failed',
  );
  await assert.rejects(
    registry.acquireBindings([registered.registrationId], undefined),
    (error: unknown) =>
      error instanceof SkillRegistryError && error.code === 'disabled',
  );
  assert.equal(registry.get(registered.registrationId)?.enabled, false);

  persistence.failNextProjectionRefresh();
  const enabled = await registry.enable(registered.registrationId);
  assert.equal(enabled.enabled, true);

  await fs.writeFile(
    path.join(source, 'SKILL.md'),
    '---\nname: refresh-failure\ndescription: Demo workflow for tests.\n---\nrefreshed\n',
  );
  const nextDigest = (await generations.inspectSource(source)).digest;
  persistence.failNextProjectionRefresh();
  const refreshed = await registry.refresh(
    registered.registrationId,
    nextDigest,
  );
  assert.equal(refreshed.manifestDigest, nextDigest);
  assert.notEqual(refreshed.generationId, registered.generationId);

  persistence.failNextProjectionRefresh();
  await registry.remove(registered.registrationId);
  assert.equal(registry.get(registered.registrationId), undefined);
  await persistence.dispose();
});

test('Skill Registry PREPARED崩溃窗口仅Roll Forward本地事实，不重执行Skill', async (t) => {
  const data = await temporary(t, 'ea-skill-roll-forward-');
  const sources = await temporary(t, 'ea-skill-roll-forward-source-');
  const source = await writeSkill(sources, 'roll-forward');
  const runtime = await openPersistenceRuntime(data);
  const persistence = new PersistenceBridge(runtime);
  const generations = new SkillGenerationStore(
    persistence.layout.skillGenerationsDir,
  );
  const registry = new SkillRegistry(persistence, generations);
  const candidate = (
    await discoverSkills([{ scope: 'global', rootPath: sources }])
  ).skills[0]!;
  const digest = (await generations.inspectSource(source)).digest;
  persistence.failNextCommittedSync();
  await assert.rejects(
    registry.register(candidate, digest),
    SkillRegistryError,
  );
  assert.equal(registry.list().length, 0);
  await persistence.dispose();

  const reopened = new PersistenceBridge(await openPersistenceRuntime(data));
  assert.equal(reopened.projections.skills.size, 1);
  const restored = new SkillRegistry(
    reopened,
    new SkillGenerationStore(reopened.layout.skillGenerationsDir),
  );
  await restored.verifyPublishedGenerations();
  await reopened.dispose();
});

test('受保护Skill上下文不被历史裁剪，超过整体预算时fail-closed', () => {
  const manager = new DefaultContextManager();
  const projected = manager.project({
    modelId: 'fixture/model',
    messages: [
      { role: 'user', content: 'old'.repeat(100) },
      { role: 'assistant', content: 'answer'.repeat(100) },
      { role: 'user', content: 'current task' },
    ],
    protectedMessages: [{ role: 'system', content: 'protected skill' }],
    capabilities: TEXT_ONLY_MODEL_CAPABILITIES,
    tokenBudget: {
      maxToolResultTokens: 100,
      maxInputTokens: 20,
      safetyMarginTokens: 2,
      charactersPerToken: 4,
    },
  });
  assert.equal(projected.messages[0]?.role, 'system');
  assert.equal(projected.messages.at(-1)?.content, 'current task');
  assert.equal(
    projected.messages.some((item) => item.content?.startsWith('old')),
    false,
  );

  assert.throws(
    () =>
      manager.project({
        modelId: 'fixture/model',
        messages: [{ role: 'user', content: 'current task' }],
        protectedMessages: [{ role: 'system', content: 'x'.repeat(100) }],
        capabilities: TEXT_ONLY_MODEL_CAPABILITIES,
        tokenBudget: {
          maxToolResultTokens: 10,
          maxInputTokens: 10,
          charactersPerToken: 1,
        },
      }),
    ContextBudgetError,
  );
});

test('Skill激活预算预检复用真实受保护上下文投影并计入完整包装', async (t) => {
  const data = await temporary(t, 'ea-skill-budget-preflight-');
  const sources = await temporary(t, 'ea-skill-budget-source-');
  const source = await writeSkill(
    sources,
    'budget',
    'Small instructions that fit the old raw-content estimate.',
  );
  const persistence = new PersistenceBridge(await openPersistenceRuntime(data));
  const generations = new SkillGenerationStore(
    persistence.layout.skillGenerationsDir,
  );
  const registry = new SkillRegistry(persistence, generations);
  const candidate = (
    await discoverSkills([{ scope: 'global', rootPath: sources }])
  ).skills[0]!;
  const registered = await registry.register(
    candidate,
    (await generations.inspectSource(source)).digest,
  );
  await persistence.requireSessionEvents('budget-session', [
    { type: 'session/created', payload: {} },
    {
      type: 'skill/selection_changed',
      payload: { skillIds: [registered.registrationId] },
    },
  ]);
  let preflightRoles: string[] = [];
  const contextManager = new DefaultContextManager();
  const skillRuntime = new SkillExecutionRuntime(registry, persistence, {
    contextManager: {
      project(request) {
        preflightRoles = request.messages.map((message) => message.role);
        return contextManager.project(request);
      },
    },
  });
  const prepared = await skillRuntime.prepare({
    sessionId: 'budget-session',
    executionId: 'budget-execution',
    input: 'task',
    maxInputTokens: 100,
    safetyMarginTokens: 0,
  });

  await assert.rejects(
    skillRuntime.activateUser('budget-execution', registered.registrationId),
    (error: unknown) =>
      error instanceof SkillActivationError && error.code === 'budget_exceeded',
  );
  assert.equal(
    skillRuntime.isActivated('budget-execution', registered.registrationId),
    false,
  );
  assert.equal(persistence.projections.skillActivations.length, 0);
  assert.deepEqual(preflightRoles, ['user']);
  await assert.rejects(
    skillRuntime.prepareModelActivation(
      'budget-execution',
      'activation-call',
      registered.registrationId,
    ),
    (error: unknown) =>
      error instanceof SkillActivationError && error.code === 'budget_exceeded',
  );
  assert.deepEqual(preflightRoles, ['user', 'assistant', 'tool']);
  await prepared.release();
  await persistence.dispose();
});

test('Skill激活提交失败不生效、重复激活幂等且下一Execution不继承', async (t) => {
  const data = await temporary(t, 'ea-skill-activation-lifecycle-');
  const sources = await temporary(t, 'ea-skill-activation-source-');
  const source = await writeSkill(sources, 'activation');
  const persistence = new PersistenceBridge(await openPersistenceRuntime(data));
  const generations = new SkillGenerationStore(
    persistence.layout.skillGenerationsDir,
  );
  const registry = new SkillRegistry(persistence, generations);
  const candidate = (
    await discoverSkills([{ scope: 'global', rootPath: sources }])
  ).skills[0]!;
  const registered = await registry.register(
    candidate,
    (await generations.inspectSource(source)).digest,
  );
  await persistence.requireSessionEvents('activation-session', [
    { type: 'session/created', payload: {} },
    {
      type: 'skill/selection_changed',
      payload: { skillIds: [registered.registrationId] },
    },
  ]);
  const skillRuntime = new SkillExecutionRuntime(registry, persistence);
  const first = await skillRuntime.prepare({
    sessionId: 'activation-session',
    executionId: 'activation-first',
    input: 'task',
    maxInputTokens: 32_768,
    safetyMarginTokens: 1_024,
  });
  persistence.failNextCommittedSync();
  await assert.rejects(
    skillRuntime.activateUser('activation-first', registered.registrationId),
    (error: unknown) =>
      error instanceof SkillActivationError &&
      error.code === 'persistence_failed',
  );
  assert.equal(
    skillRuntime.isActivated('activation-first', registered.registrationId),
    false,
  );
  await first.release();
  await persistence.dispose();

  const reopened = new PersistenceBridge(await openPersistenceRuntime(data));
  const restoredRegistry = new SkillRegistry(
    reopened,
    new SkillGenerationStore(reopened.layout.skillGenerationsDir),
  );
  const restoredRuntime = new SkillExecutionRuntime(restoredRegistry, reopened);
  const activationCount = reopened.projections.skillActivations.length;
  const second = await restoredRuntime.prepare({
    sessionId: 'activation-session',
    executionId: 'activation-second',
    input: 'next task',
    maxInputTokens: 32_768,
    safetyMarginTokens: 1_024,
  });
  assert.equal(
    restoredRuntime.isActivated('activation-second', registered.registrationId),
    false,
  );
  await restoredRuntime.activateUser(
    'activation-second',
    registered.registrationId,
  );
  await restoredRuntime.activateUser(
    'activation-second',
    registered.registrationId,
  );
  assert.equal(
    reopened.projections.skillActivations.length,
    activationCount + 1,
  );
  await second.release();
  const third = await restoredRuntime.prepare({
    sessionId: 'activation-session',
    executionId: 'activation-third',
    input: 'third task',
    maxInputTokens: 32_768,
    safetyMarginTokens: 1_024,
  });
  assert.equal(
    restoredRuntime.isActivated('activation-third', registered.registrationId),
    false,
  );
  await third.release();
  await reopened.dispose();
});

test('Skill资源读取拒绝未激活、跨Workspace与遍历，并以Artifact承载大/二进制旧Generation资源', async (t) => {
  const data = await temporary(t, 'ea-skill-resource-data-');
  const sources = await temporary(t, 'ea-skill-resource-source-');
  const source = await writeSkill(sources, 'resources');
  const large = 'L'.repeat(256 * 1024 + 1);
  const binary = Uint8Array.from([0, 255, 1, 254, 2]);
  await fs.writeFile(path.join(source, 'references', 'large.txt'), large);
  await fs.writeFile(path.join(source, 'references', 'blob.bin'), binary);
  const persistence = new PersistenceBridge(await openPersistenceRuntime(data));
  await persistence.requireWorkspaceRecords([
    {
      type: 'workspace/registered',
      payload: {
        workspaceId: 'workspace-one',
        name: 'one',
        rootPath: sources,
      },
    },
  ]);
  const generations = new SkillGenerationStore(
    persistence.layout.skillGenerationsDir,
  );
  const registry = new SkillRegistry(persistence, generations);
  const candidate = (
    await discoverSkills([
      {
        scope: 'workspace',
        workspaceId: 'workspace-one',
        rootPath: sources,
      },
    ])
  ).skills[0]!;
  const registered = await registry.register(
    candidate,
    (await generations.inspectSource(source)).digest,
  );
  await assert.rejects(
    registry.acquireBindings([registered.registrationId], 'workspace-two'),
    (error: unknown) =>
      error instanceof SkillRegistryError && error.code === 'scope_mismatch',
  );
  await persistence.requireSessionEvents('resource-session', [
    { type: 'session/created', payload: {} },
    {
      type: 'skill/selection_changed',
      payload: { skillIds: [registered.registrationId] },
    },
  ]);
  const skillRuntime = new SkillExecutionRuntime(registry, persistence);
  const first = await skillRuntime.prepare({
    sessionId: 'resource-session',
    executionId: 'resource-first',
    workspaceId: 'workspace-one',
    input: 'read resources',
    maxInputTokens: 32_768,
    safetyMarginTokens: 1_024,
  });
  const coordinator = new WorkspaceAccessCoordinator();
  const registrations = createSkillTools({
    runtime: skillRuntime,
    registry,
    artifacts: persistence.artifacts,
    persistence,
    workspaces: new WorkspaceManager({ coordinator }),
    coordinator,
  });
  const read = registrations.find(
    (item) => item.spec.name === 'read_skill_resource',
  )!;
  const context = {
    toolCallId: 'read',
    executionId: 'resource-first',
    workspaceId: 'workspace-one',
    signal: new AbortController().signal,
  };
  await assert.rejects(
    async () =>
      read.handler(
        { skillId: registered.registrationId, path: 'references/guide.txt' },
        context,
      ),
    /activated/,
  );
  await skillRuntime.activateUser('resource-first', registered.registrationId);
  await assert.rejects(
    async () =>
      read.handler(
        { skillId: registered.registrationId, path: '../SKILL.md' },
        context,
      ),
    /invalid/,
  );

  await fs.writeFile(path.join(source, 'references', 'guide.txt'), 'guide-v2');
  const refreshed = await registry.refresh(
    registered.registrationId,
    (await generations.inspectSource(source)).digest,
  );
  assert.notEqual(refreshed.generationId, registered.generationId);
  const oldGuide = await read.handler(
    { skillId: registered.registrationId, path: 'references/guide.txt' },
    context,
  );
  assert.equal(oldGuide.content, 'guide-v1');

  for (const resourcePath of ['references/large.txt', 'references/blob.bin']) {
    const result = await read.handler(
      { skillId: registered.registrationId, path: resourcePath },
      context,
    );
    const block = result.data?.content[0];
    assert.equal(block?.type, 'embedded_resource');
    if (block?.type !== 'embedded_resource' || !block.artifact) {
      assert.fail('Large and binary Skill resources must be Artifact-backed.');
    }
    assert.deepEqual(
      await persistence.artifacts.read(block.artifact),
      resourcePath.endsWith('.txt') ? new TextEncoder().encode(large) : binary,
    );
    assert.equal(block.metadata?.generationId, registered.generationId);
  }
  await first.release();

  const second = await skillRuntime.prepare({
    sessionId: 'resource-session',
    executionId: 'resource-second',
    workspaceId: 'workspace-one',
    input: 'read refreshed resource',
    maxInputTokens: 32_768,
    safetyMarginTokens: 1_024,
  });
  await skillRuntime.activateUser('resource-second', registered.registrationId);
  const refreshedGuide = await read.handler(
    { skillId: registered.registrationId, path: 'references/guide.txt' },
    { ...context, executionId: 'resource-second' },
  );
  assert.equal(refreshedGuide.content, 'guide-v2');
  await second.release();
  await persistence.dispose();
});

test('Skill脚本暂存对部分写入、清理失败、碰撞、UNSAFE及取消超时均fail-closed', async (t) => {
  const data = await temporary(t, 'ea-skill-stage-data-');
  const workspaceRoot = await temporary(t, 'ea-skill-stage-workspace-');
  const sourceRoot = path.join(workspaceRoot, '.agents', 'skills');
  await fs.mkdir(sourceRoot, { recursive: true });
  const source = await writeSkill(sourceRoot, 'stage');
  const persistence = new PersistenceBridge(await openPersistenceRuntime(data));
  const coordinator = new WorkspaceAccessCoordinator();
  const workspaces = new WorkspaceManager({ coordinator });
  const workspace = await workspaces.register('stage', workspaceRoot);
  await persistence.requireWorkspaceRecords([
    {
      type: 'workspace/registered',
      payload: {
        workspaceId: workspace.id,
        name: workspace.name,
        rootPath: workspace.rootPath,
      },
    },
  ]);
  const generations = new SkillGenerationStore(
    persistence.layout.skillGenerationsDir,
  );
  const registry = new SkillRegistry(persistence, generations);
  const candidate = (
    await discoverSkills([
      {
        scope: 'workspace',
        workspaceId: workspace.id,
        rootPath: sourceRoot,
      },
    ])
  ).skills[0]!;
  const registered = await registry.register(
    candidate,
    (await generations.inspectSource(source)).digest,
  );
  await persistence.requireSessionEvents('stage-session', [
    { type: 'session/created', payload: { workspaceId: workspace.id } },
    {
      type: 'skill/selection_changed',
      payload: { skillIds: [registered.registrationId] },
    },
  ]);
  const skillRuntime = new SkillExecutionRuntime(registry, persistence);
  const approval = new ApprovalService();
  const toolRegistry = new DefaultToolRegistry();
  toolRegistry.replaceOwned(
    registry,
    createSkillTools({
      runtime: skillRuntime,
      registry,
      artifacts: persistence.artifacts,
      persistence,
      workspaces,
      coordinator,
    }),
  );
  const executor = new GuardedToolExecutor(toolRegistry, {
    approval,
    coordinator,
    persistence,
    handlerSettleGraceMs: 100,
  });
  const unsubscribe = approval.subscribe((request) => {
    approval.decide(request.id, 'approve');
  });
  const originalReadFile = generations.readFile.bind(generations);
  const originalRemove = fs.rm.bind(fs);
  const runDirectory = (executionId: string) =>
    path.join(
      workspaceRoot,
      '.easy-agent',
      'runs',
      createHash('sha256').update(executionId).digest('hex').slice(0, 20),
      'skills',
    );
  const recover = async () => {
    const projection = persistence.projections.workspaces.get(workspace.id)!;
    await persistence.requireWorkspaceRecords([
      {
        type: 'workspace/recovered',
        payload: {
          workspaceId: workspace.id,
          coveredActivityIds: [...projection.openIntents],
        },
      },
    ]);
    coordinator.recover(workspace.id);
  };
  const prepare = async (executionId: string) => {
    const prepared = await skillRuntime.prepare({
      sessionId: 'stage-session',
      executionId,
      workspaceId: workspace.id,
      input: 'stage script',
      maxInputTokens: 32_768,
      safetyMarginTokens: 1_024,
    });
    await skillRuntime.activateUser(executionId, registered.registrationId);
    return prepared;
  };
  const stage = (
    executionId: string,
    toolCallId: string,
    options: {
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    } = {},
  ) =>
    executor.execute(
      {
        id: toolCallId,
        name: 'prepare_skill_script',
        argumentsJson: JSON.stringify({
          skillId: registered.registrationId,
          scriptPath: 'scripts/run.sh',
          includePaths: ['references/guide.txt'],
        }),
      },
      {
        sessionId: 'stage-session',
        executionId,
        workspaceId: workspace.id,
        ...options,
      },
    );

  try {
    const partial = await prepare('stage-partial');
    Object.defineProperty(generations, 'readFile', {
      configurable: true,
      value: async (generationId: string, relativePath: string) => {
        if (relativePath === 'references/guide.txt') {
          throw new Error('injected partial write failure');
        }
        return originalReadFile(generationId, relativePath);
      },
    });
    const partialResult = await stage('stage-partial', 'stage-partial-call');
    assert.equal(partialResult.status, 'error');
    const partialEntries = await fs.readdir(runDirectory('stage-partial'));
    assert.equal(
      partialEntries.some((entry) => entry.startsWith('.stage-')),
      false,
    );
    assert.equal(coordinator.safety(workspace.id), 'UNSAFE');
    await partial.release();
    await recover();

    const cleanup = await prepare('stage-cleanup-failure');
    const cleanupParent = runDirectory('stage-cleanup-failure');
    Object.defineProperty(generations, 'readFile', {
      configurable: true,
      value: async (generationId: string, relativePath: string) => {
        if (relativePath === 'references/guide.txt') {
          throw new Error('injected cleanup failure');
        }
        return originalReadFile(generationId, relativePath);
      },
    });
    Object.defineProperty(fs, 'rm', {
      configurable: true,
      value: async (
        target: string,
        options?: { recursive?: boolean; force?: boolean },
      ) => {
        if (target.includes(`${path.sep}.stage-`)) {
          throw Object.assign(new Error('injected cleanup failure'), {
            code: 'EACCES',
          });
        }
        return options === undefined
          ? originalRemove(target)
          : originalRemove(target, options);
      },
    });
    const cleanupResult = await stage(
      'stage-cleanup-failure',
      'stage-cleanup-call',
    );
    assert.equal(cleanupResult.status, 'error');
    Object.defineProperty(fs, 'rm', {
      configurable: true,
      value: originalRemove,
    });
    const cleanupEntries = await fs.readdir(cleanupParent);
    assert.equal(
      cleanupEntries.some((entry) => entry.startsWith('.stage-')),
      true,
    );
    assert.equal(coordinator.safety(workspace.id), 'UNSAFE');
    await cleanup.release();
    await fs.rm(cleanupParent, { recursive: true, force: true });
    await recover();

    Object.defineProperty(generations, 'readFile', {
      configurable: true,
      value: originalReadFile,
    });
    const collision = await prepare('stage-collision');
    const commit = persistence.requireSessionAndWorkspace.bind(persistence);
    let lockedDuringSettlement = false;
    const settlement = t.mock.method(
      persistence,
      'requireSessionAndWorkspace',
      async (...args: Parameters<typeof commit>) => {
        const transaction = await commit(...args);
        if (
          args[2].some(
            (record) => record.type === 'workspace/skill_stage_settled',
          )
        )
          lockedDuringSettlement = coordinator.hasActiveAccess(workspace.id);
        return transaction;
      },
    );
    const published = await stage('stage-collision', 'stage-first-call');
    settlement.mock.restore();
    assert.equal(lockedDuringSettlement, true);
    assert.equal(coordinator.hasActiveAccess(workspace.id), false);
    assert.equal(published.status, 'success');
    const publishedPath = JSON.parse(published.content) as { path: string };
    const collisionResult = await stage('stage-collision', 'stage-second-call');
    assert.equal(collisionResult.status, 'error');
    assert.equal(
      await fs.readFile(path.join(workspaceRoot, publishedPath.path), 'utf8'),
      'echo safe\n',
    );
    assert.equal(coordinator.safety(workspace.id), 'UNSAFE');
    await collision.release();
    await recover();

    const timed = await prepare('stage-timeout');
    // Target an in-flight stage, independent of dispatch/Journal latency under load.
    // Only the timer is virtual. The tool, intent, filesystem and cleanup are real.
    const timeoutMs = 30_000;
    let readingAfterIntent = false;
    Object.defineProperty(generations, 'readFile', {
      configurable: true,
      value: async (generationId: string, relativePath: string) => {
        if (relativePath === 'scripts/run.sh') {
          readingAfterIntent =
            persistence.projections.workspaces.get(workspace.id)!.openIntents
              .size > 0;
          t.mock.timers.tick(timeoutMs);
        }
        return originalReadFile(generationId, relativePath);
      },
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      await assert.rejects(
        stage('stage-timeout', 'stage-timeout-call', { timeoutMs }),
        (error: unknown) =>
          error instanceof ToolExecutionError && error.code === 'timeout',
      );
    } finally {
      t.mock.timers.reset();
    }
    assert.equal(readingAfterIntent, true);
    assert.equal(coordinator.safety(workspace.id), 'UNSAFE');
    await timed.release();
    await recover();

    Object.defineProperty(generations, 'readFile', {
      configurable: true,
      value: originalReadFile,
    });
    const cancelled = await prepare('stage-cancelled');
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      stage('stage-cancelled', 'stage-cancelled-call', {
        signal: controller.signal,
      }),
      (error: unknown) =>
        error instanceof ToolExecutionError && error.code === 'aborted',
    );
    assert.equal(
      await fs.lstat(runDirectory('stage-cancelled')).then(
        () => true,
        () => false,
      ),
      false,
    );
    assert.equal(coordinator.safety(workspace.id), 'NORMAL');
    await cancelled.release();
  } finally {
    Object.defineProperty(generations, 'readFile', {
      configurable: true,
      value: originalReadFile,
    });
    Object.defineProperty(fs, 'rm', {
      configurable: true,
      value: originalRemove,
    });
    unsubscribe();
    await persistence.dispose();
  }
});

async function* response(
  request: ModelRequest,
  calls: readonly ModelToolCall[] = [],
): AsyncGenerator<ModelStreamEvent> {
  yield { type: 'message_start', model: request.model };
  if (calls.length === 0) yield { type: 'text_delta', text: 'done' };
  for (const [index, call] of calls.entries()) {
    yield {
      type: 'tool_call_delta',
      index,
      id: call.id,
      name: call.name,
      argumentsDelta: call.argumentsJson,
    };
  }
  yield {
    type: 'message_end',
    response: {
      model: request.model,
      message: {
        role: 'assistant',
        content: calls.length === 0 ? 'done' : null,
        ...(calls.length === 0 ? {} : { toolCalls: [...calls] }),
      },
      finishReason: calls.length === 0 ? 'stop' : 'tool_calls',
    },
  };
}

test('Application保留Discovery根级诊断，即使没有任何Skill候选', async (t) => {
  const data = await temporary(t, 'ea-skill-root-diagnostic-data-');
  const workspaceRoot = await temporary(t, 'ea-skill-root-diagnostic-root-');
  await fs.mkdir(path.join(workspaceRoot, '.agents'), { recursive: true });
  await fs.writeFile(
    path.join(workspaceRoot, '.agents', 'skills'),
    'not a directory',
  );
  const client: ModelClient = {
    async generate() {
      assert.fail('Default loop must use stream().');
    },
    stream(request) {
      return response(request);
    },
  };
  const application = await bootstrap(
    resolveConfig({
      fileConfig: {
        providers: {
          fixture: {
            type: 'openai-compatible',
            baseURL: 'https://provider.invalid/v1',
          },
        },
        models: ['fixture/model'],
        defaultModel: 'fixture/model',
        workspace: { path: workspaceRoot },
        persistence: { dataDir: data },
      },
    }),
    {
      providerFactories: {
        'openai-compatible': () => ({ client }),
      },
    },
  );
  const discovered = await application.service.discoverSkills({
    scope: 'workspace',
  });
  assert.deepEqual(discovered.skills, []);
  const canonicalRoot = application.service.listWorkspaces()[0]!.rootPath;
  assert.ok(
    discovered.diagnostics.some(
      (item) =>
        item.code === 'skill_directory_unsafe' &&
        item.path === path.join(canonicalRoot, '.agents', 'skills'),
    ),
  );
  await application.dispose();
});

test('Bootstrap后动态登记的Workspace立即加入Skill发现与注册根', async (t) => {
  const data = await temporary(t, 'ea-skill-dynamic-workspace-data-');
  const defaultRoot = await temporary(t, 'ea-skill-dynamic-default-');
  const dynamicRoot = await temporary(t, 'ea-skill-dynamic-root-');
  const client: ModelClient = {
    async generate() {
      assert.fail('Default loop must use stream().');
    },
    stream(request) {
      return response(request);
    },
  };
  const application = await bootstrap(
    resolveConfig({
      fileConfig: {
        providers: {
          fixture: {
            type: 'openai-compatible',
            baseURL: 'https://provider.invalid/v1',
          },
        },
        models: ['fixture/model'],
        defaultModel: 'fixture/model',
        workspace: { path: defaultRoot },
        persistence: { dataDir: data },
      },
    }),
    {
      providerFactories: {
        'openai-compatible': () => ({ client }),
      },
    },
  );
  const workspace = await application.service.registerWorkspace(
    'dynamic',
    dynamicRoot,
  );
  const skillRoot = path.join(dynamicRoot, '.agents', 'skills');
  await fs.mkdir(skillRoot, { recursive: true });
  await writeSkill(skillRoot, 'dynamic');

  const discovered = await application.service.discoverSkills({
    scope: 'workspace',
    workspaceId: workspace.id,
  });
  assert.equal(discovered.diagnostics.length, 0);
  assert.equal(discovered.skills.length, 1);
  assert.equal(discovered.skills[0]?.manifest?.name, 'dynamic');
  assert.equal(discovered.skills[0]?.workspaceId, workspace.id);
  const registered = await application.service.registerSkill({
    discoveryId: discovered.skills[0]!.discoveryId,
    confirmedDigest: discovered.skills[0]!.candidateDigest!,
  });
  assert.equal(registered.workspaceId, workspace.id);
  assert.equal(
    registered.sourcePath,
    path.join(workspace.rootPath, '.agents', 'skills', 'dynamic'),
  );
  await application.dispose();
});

test('精确候选注册在Workspace根超过Discovery批次上限时仍可定位', async (t) => {
  const data = await temporary(t, 'ea-skill-many-workspaces-data-');
  const defaultRoot = await temporary(t, 'ea-skill-many-workspaces-default-');
  const client: ModelClient = {
    async generate() {
      assert.fail('Default loop must use stream().');
    },
    stream(request) {
      return response(request);
    },
  };
  const application = await bootstrap(
    resolveConfig({
      fileConfig: {
        providers: {
          fixture: {
            type: 'openai-compatible',
            baseURL: 'https://provider.invalid/v1',
          },
        },
        models: ['fixture/model'],
        defaultModel: 'fixture/model',
        workspace: { path: defaultRoot },
        persistence: { dataDir: data },
      },
    }),
    {
      providerFactories: {
        'openai-compatible': () => ({ client }),
      },
    },
  );
  let targetWorkspaceId = '';
  let targetRoot = '';
  for (let index = 0; index < 15; index++) {
    const workspaceRoot = await temporary(
      t,
      `ea-skill-many-workspaces-${index}-`,
    );
    const workspace = await application.service.registerWorkspace(
      `workspace-${index}`,
      workspaceRoot,
    );
    if (index === 14) {
      targetWorkspaceId = workspace.id;
      targetRoot = workspace.rootPath;
    }
  }
  assert.equal(application.service.listWorkspaces().length, 16);
  const skillRoot = path.join(targetRoot, '.agents', 'skills');
  await fs.mkdir(skillRoot, { recursive: true });
  await writeSkill(skillRoot, 'specific');

  const discovered = await application.service.discoverSkills({
    scope: 'workspace',
    workspaceId: targetWorkspaceId,
  });
  assert.equal(discovered.skills.length, 1);
  const registered = await application.service.registerSkill({
    discoveryId: discovered.skills[0]!.discoveryId,
    confirmedDigest: discovered.skills[0]!.candidateDigest!,
  });
  assert.equal(registered.manifest.name, 'specific');
  assert.equal(registered.workspaceId, targetWorkspaceId);
  await application.dispose();
});

test('Workspace删除与Workspace Skill注册竞态由生命周期租约串行且不能双成功', async (t) => {
  const data = await temporary(t, 'ea-skill-workspace-race-data-');
  const workspaceRoot = await temporary(t, 'ea-skill-workspace-race-root-');
  const skillRoot = path.join(workspaceRoot, '.agents', 'skills');
  await fs.mkdir(skillRoot, { recursive: true });
  await writeSkill(skillRoot, 'workspace-race');
  const client: ModelClient = {
    async generate() {
      assert.fail('Default loop must use stream().');
    },
    stream(request) {
      return response(request);
    },
  };
  const application = await bootstrap(
    resolveConfig({
      fileConfig: {
        providers: {
          fixture: {
            type: 'openai-compatible',
            baseURL: 'https://provider.invalid/v1',
          },
        },
        models: ['fixture/model'],
        defaultModel: 'fixture/model',
        workspace: { path: workspaceRoot },
        persistence: { dataDir: data },
      },
    }),
    {
      providerFactories: {
        'openai-compatible': () => ({ client }),
      },
    },
  );
  const workspace = application.service.listWorkspaces()[0]!;
  const candidate = (
    await application.service.discoverSkills({ scope: 'workspace' })
  ).skills[0]!;
  const registration = application.service.registerSkill({
    discoveryId: candidate.discoveryId,
    confirmedDigest: candidate.candidateDigest!,
  });
  const removal = application.service.removeWorkspace(workspace.id);
  const [registered, removed] = await Promise.allSettled([
    registration,
    removal,
  ]);
  assert.notEqual(
    registered.status === 'fulfilled' &&
      removed.status === 'fulfilled' &&
      removed.value,
    true,
  );
  if (registered.status === 'fulfilled') {
    assert.equal(removed.status, 'rejected');
    assert.equal(application.service.listWorkspaces().length, 1);
  } else {
    assert.equal(removed.status, 'fulfilled');
    if (removed.status === 'fulfilled') assert.equal(removed.value, true);
    assert.equal(application.service.listWorkspaces().length, 0);
  }
  await application.dispose();
});

test('Bootstrap端到端：选择快照条件发布工具，/skill语义在模型前持久化并注入', async (t) => {
  const data = await temporary(t, 'ea-skill-e2e-data-');
  const workspace = await temporary(t, 'ea-skill-e2e-workspace-');
  const skillRoot = path.join(workspace, '.agents', 'skills');
  await fs.mkdir(skillRoot, { recursive: true });
  await writeSkill(skillRoot, 'e2e', 'E2E_PROTECTED_INSTRUCTION');
  const requests: ModelRequest[] = [];
  const client: ModelClient = {
    async generate() {
      assert.fail('Default loop must use stream().');
    },
    stream(request) {
      requests.push(structuredClone(request));
      return response(request);
    },
  };
  const application = await bootstrap(
    resolveConfig({
      fileConfig: {
        providers: {
          fixture: {
            type: 'openai-compatible',
            baseURL: 'https://provider.invalid/v1',
          },
        },
        models: ['fixture/model'],
        defaultModel: 'fixture/model',
        workspace: { path: workspace },
        persistence: { dataDir: data },
      },
    }),
    {
      providerFactories: {
        'openai-compatible': () => ({ client }),
      },
    },
  );
  const discovered = await application.service.discoverSkills({
    scope: 'workspace',
  });
  const candidate = discovered.skills[0]!;
  const registered = await application.service.registerSkill({
    discoveryId: candidate.discoveryId,
    confirmedDigest: candidate.candidateDigest!,
  });
  const unsafeSource = await writeSkill(skillRoot, 'snapshot-failure');
  await fs.symlink(
    path.join(unsafeSource, 'SKILL.md'),
    path.join(unsafeSource, 'references', 'unsafe-link'),
  );
  const unsafeCandidate = (
    await application.service.discoverSkills({ scope: 'workspace' })
  ).skills.find((item) => item.manifest?.name === 'snapshot-failure');
  assert.equal(unsafeCandidate?.candidateDigest, undefined);
  assert.ok(
    unsafeCandidate?.diagnostics.some(
      (diagnostic) => diagnostic.code === 'source_snapshot_failed',
    ),
  );
  const selectedSession = await application.service.createSession();
  await application.service.setSessionSkills(selectedSession.sessionId, [
    registered.registrationId,
  ]);
  const selected = application.service.submitWithSkill(
    selectedSession.sessionId,
    registered.registrationId,
    'use the skill',
  );
  assert.equal((await selected.result).status, 'COMPLETED');

  const plainSession = await application.service.createSession();
  assert.equal(
    (await application.service.submit(plainSession.sessionId, 'plain').result)
      .status,
    'COMPLETED',
  );
  const restrictedSession = await application.service.createSession({
    config: { tools: { allowedNames: ['read_file'] } },
  });
  await application.service.setSessionSkills(restrictedSession.sessionId, [
    registered.registrationId,
  ]);
  const restrictedResult = await application.service.submitWithSkill(
    restrictedSession.sessionId,
    registered.registrationId,
    'restricted tools',
  ).result;
  assert.equal(
    restrictedResult.status,
    'COMPLETED',
    JSON.stringify(restrictedResult),
  );
  assert.match(
    requests[0]!.messages
      .filter((item) => item.role === 'system')
      .map((item) => item.content)
      .join('\n'),
    /E2E_PROTECTED_INSTRUCTION/,
  );
  assert.deepEqual(
    requests[0]!.tools
      ?.map((item) => item.name)
      .filter((name) => name.includes('skill')),
    ['activate_skill', 'read_skill_resource', 'prepare_skill_script'],
  );
  assert.deepEqual(
    requests[1]!.tools
      ?.map((item) => item.name)
      .filter((name) => name.includes('skill')),
    [],
  );
  assert.deepEqual(
    requests[2]!.tools?.map((item) => item.name),
    ['read_file'],
  );
  assert.match(
    requests[2]!.messages
      .filter((item) => item.role === 'system')
      .map((item) => item.content)
      .join('\n'),
    /E2E_PROTECTED_INSTRUCTION/,
  );
  await application.dispose();

  const reopened = await openPersistenceRuntime(data);
  assert.equal(reopened.projections.skillActivations.length, 2);
  assert.ok(
    reopened.projections.skillActivations.every(
      (activation) => activation.source === 'user',
    ),
  );
  await reopened.dispose();
});

test('模型激活、资源读取、脚本预备与独立Terminal审批走通完整Tool事务链', async (t) => {
  const data = await temporary(t, 'ea-skill-tools-data-');
  const workspace = await temporary(t, 'ea-skill-tools-workspace-');
  const skillRoot = path.join(workspace, '.agents', 'skills');
  await fs.mkdir(skillRoot, { recursive: true });
  await writeSkill(skillRoot, 'tools', 'TOOLS_PROTECTED_INSTRUCTION');
  const requests: ModelRequest[] = [];
  let registrationId = '';
  const client: ModelClient = {
    async generate() {
      assert.fail('Default loop must use stream().');
    },
    stream(request) {
      requests.push(structuredClone(request));
      if (requests.length === 2) {
        const stage = request.messages.find(
          (item) => item.role === 'tool' && item.toolCallId === 'stage',
        );
        assert.equal(typeof stage?.content, 'string');
        const staged = JSON.parse(stage!.content!) as { path: string };
        return response(request, [
          {
            id: 'terminal',
            name: 'terminal',
            argumentsJson: JSON.stringify({ command: `sh ${staged.path}` }),
          },
        ]);
      }
      return response(
        request,
        requests.length === 1
          ? [
              {
                id: 'activate',
                name: 'activate_skill',
                argumentsJson: JSON.stringify({ skillId: registrationId }),
              },
              {
                id: 'read',
                name: 'read_skill_resource',
                argumentsJson: JSON.stringify({
                  skillId: registrationId,
                  path: 'references/guide.txt',
                }),
              },
              {
                id: 'stage',
                name: 'prepare_skill_script',
                argumentsJson: JSON.stringify({
                  skillId: registrationId,
                  scriptPath: 'scripts/run.sh',
                  includePaths: ['references/guide.txt'],
                }),
              },
            ]
          : [],
      );
    },
  };
  const application = await bootstrap(
    resolveConfig({
      fileConfig: {
        providers: {
          fixture: {
            type: 'openai-compatible',
            baseURL: 'https://provider.invalid/v1',
          },
        },
        models: ['fixture/model'],
        defaultModel: 'fixture/model',
        workspace: { path: workspace },
        persistence: { dataDir: data },
      },
    }),
    {
      providerFactories: {
        'openai-compatible': () => ({ client }),
      },
    },
  );
  const candidate = (
    await application.service.discoverSkills({ scope: 'workspace' })
  ).skills[0]!;
  registrationId = (
    await application.service.registerSkill({
      discoveryId: candidate.discoveryId,
      confirmedDigest: candidate.candidateDigest!,
    })
  ).registrationId;
  const session = await application.service.createSession();
  await application.service.setSessionSkills(session.sessionId, [
    registrationId,
  ]);
  let stagingReview: unknown;
  const unsubscribe = application.service.subscribeApprovals((approval) => {
    if (
      approval.toolName === 'prepare_skill_script' &&
      approval.status === 'PENDING'
    )
      stagingReview = application.service.getApproval(
        session.sessionId,
        approval.id,
      )?.arguments;
    application.service.decideApproval(approval.id, 'approve');
  });
  try {
    const result = await application.service.submit(
      session.sessionId,
      'run tools',
    ).result;
    assert.equal(result.status, 'COMPLETED');
  } finally {
    unsubscribe();
  }
  assert.deepEqual(stagingReview, {
    skillId: registrationId,
    scriptPath: 'scripts/run.sh',
    includePaths: ['references/guide.txt'],
  });
  assert.match(
    requests[1]!.messages
      .filter((item) => item.role === 'system')
      .map((item) => item.content)
      .join('\n'),
    /TOOLS_PROTECTED_INSTRUCTION/,
  );
  assert.ok(
    requests[1]!.messages.some(
      (item) => item.role === 'tool' && item.content.includes('guide-v1'),
    ),
  );
  const stageResult = requests[1]!.messages.find(
    (item) => item.role === 'tool' && item.toolCallId === 'stage',
  );
  assert.match(stageResult?.content ?? '', /"executed":false/);
  assert.equal(typeof stageResult?.content, 'string');
  const stagePath = JSON.parse(stageResult!.content!) as { path: string };
  assert.equal(
    await fs.readFile(path.join(workspace, stagePath.path), 'utf8'),
    'echo safe\n',
  );
  const stagingParent = path.dirname(
    path.dirname(path.dirname(path.join(workspace, stagePath.path))),
  );
  assert.equal(
    (await fs.readdir(stagingParent)).some((name) =>
      name.startsWith('.stage-'),
    ),
    false,
  );
  assert.ok(
    requests[2]!.messages.some(
      (item) =>
        item.role === 'tool' &&
        item.toolCallId === 'terminal' &&
        item.content.includes('safe'),
    ),
  );
  await application.dispose();

  const reopened = await openPersistenceRuntime(data);
  assert.equal(reopened.projections.skillActivations.length, 1);
  assert.equal(reopened.projections.skillActivations[0]?.source, 'model');
  const workspaceProjection = [...reopened.projections.workspaces.values()][0]!;
  assert.equal(workspaceProjection.openIntents.size, 0);
  await reopened.dispose();
});
