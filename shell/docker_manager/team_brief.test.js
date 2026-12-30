const assert = require('node:assert/strict');
const { test } = require('node:test');

const { mergeTeamSecrets, teamFiles, teamForNode, teamSecretKey, TEAM_INCLUDE_FILE, TEAM_SKILL_FILE } = require('./team_brief');

const teamSkillMarkdown = (team) => teamFiles(team)[TEAM_SKILL_FILE];

const link = (source, target) => ({
  source,
  target,
  connection: { networkName: 'n', aliases: { [source]: `a0-${source.slice(6)}`, [target]: `a0-${target.slice(6)}` } }
});
const topology = {
  nodes: [
    { id: 'local:aaa', label: 'Planner', role: 'coordinator', purpose: '' },
    { id: 'local:bbb', label: 'Worker "B"', role: 'worker', purpose: 'Runs code\nand tests' },
    { id: 'local:ccc', label: 'Loner', role: 'peer' }
  ],
  edges: [link('local:aaa', 'local:bbb'), { source: 'local:bbb', target: 'local:ccc' }]
};

test('the arrow decides who may delegate to whom', () => {
  const planner = teamForNode(topology, 'local:aaa');
  assert.deepEqual(planner.delegates.map((mate) => mate.id), ['local:bbb']);
  assert.deepEqual(planner.requesters, []);
  const worker = teamForNode(topology, 'local:bbb');
  assert.deepEqual(worker.delegates, [], 'an unconnected link tells nobody anything');
  assert.deepEqual(worker.requesters.map((mate) => mate.id), ['local:aaa']);
  assert.equal(teamForNode(topology, 'local:ccc'), null);
});

test('the source learns purpose, address and secret alias of its teammate', () => {
  const text = teamSkillMarkdown(teamForNode(topology, 'local:aaa'));
  assert.match(text, /^---\nname: launcher-team\ndescription: "Your teammates, separate Agent Zeros\. Load to delegate to: Worker \\"B\\""\ntriggers: \[.*"Worker \\"B\\""\]\n---\n/);
  assert.match(text, /- \*\*Worker "B"\*\* \(worker\): Runs code and tests\n/);
  assert.ok(text.includes('`http://a0-bbb/a2a/t-§§secret(A0_TEAM_BBB)`'));
  assert.match(text, /Split the work/);
});

test('who can delegate knows it in every chat, others only when they look', () => {
  const planner = teamFiles(teamForNode(topology, 'local:aaa'));
  assert.ok(planner[TEAM_SKILL_FILE].endsWith(`\n\n${planner[TEAM_INCLUDE_FILE]}`));
  assert.match(planner[TEAM_INCLUDE_FILE], /^# Your team\n/);
  assert.match(planner[TEAM_INCLUDE_FILE], /`call_subordinate` never reaches them/);
  assert.equal(teamFiles(teamForNode(topology, 'local:bbb'))[TEAM_INCLUDE_FILE], '');
  assert.deepEqual(Object.values(teamFiles(null)), ['', '']);
});

test('a remote teammate is reached at its web address', () => {
  const remote = { id: 'remote:r1', kind: 'remote', label: 'VPS', role: 'worker', url: 'https://vps.example/some/page' };
  const edges = [{ source: 'local:aaa', target: 'remote:r1', connection: { connectedAt: '' } }];
  const text = teamSkillMarkdown(teamForNode({ nodes: [...topology.nodes, remote], edges }, 'local:aaa'));
  const key = teamSecretKey('remote:r1');
  assert.match(key, /^A0_TEAM_[0-9A-F]{12}$/);
  assert.ok(text.includes(`\`https://vps.example/a2a/t-§§secret(${key})\``));
});

test('the target learns its role but gets no way to call back', () => {
  const text = teamSkillMarkdown(teamForNode(topology, 'local:bbb'));
  assert.match(text, /You are a worker\. Load when you get work from: Planner/);
  assert.match(text, /Your purpose: Runs code and tests/);
  assert.doesNotMatch(text, /agent_url|secret/);
});

test('descriptions stay within what Agent Zero shows in every chat', () => {
  const nodes = [topology.nodes[0], ...Array.from({ length: 9 }, (_, i) => ({ id: `local:d${i}`, label: `Teammate number ${i}`, role: 'tool' }))];
  const team = teamForNode({ nodes, edges: nodes.slice(1).map((node) => link('local:aaa', node.id)) }, 'local:aaa');
  const description = JSON.parse(teamSkillMarkdown(team).match(/^description: (.*)$/m)[1]);
  assert.ok(description.length <= 100, String(description.length));
});

test('team secrets merge without touching the others', () => {
  const key = teamSecretKey('local:bbbbbbbbbbbbbbbb');
  assert.equal(key, 'A0_TEAM_BBBBBBBBBBBB');
  const stored = '# mine\nAPI=***\nA0_TEAM_AAA=***\nA0_TEAM_CCC=***';
  assert.deepEqual(mergeTeamSecrets(stored, ['A0_TEAM_AAA', key], { [key]: 'tok' }), {
    text: `# mine\nAPI=***\nA0_TEAM_AAA=***\n${key}=tok`,
    changed: true
  });
  assert.equal(mergeTeamSecrets(stored, ['A0_TEAM_AAA'], { A0_TEAM_AAA: 'new' }).text, '# mine\nAPI=***\nA0_TEAM_AAA=new');
  assert.deepEqual(mergeTeamSecrets('API=***', []), { text: 'API=***', changed: false });
  assert.equal(mergeTeamSecrets('', [], { [key]: 'tok' }).text, `${key}=tok`);
});
