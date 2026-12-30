const { createHash } = require('node:crypto');

// What an Instance is told about its team: who it may delegate to and how, and one
// secret per teammate so access tokens never reach a model. The text is a skill, and
// for an Instance that can delegate also a prompt include: models that saw only the
// skill's description in the list did the work alone or asked an internal subordinate.
const TEAM_SKILL_NAME = 'launcher-team';
const TEAM_SKILL_DIR = `/a0/usr/skills/${TEAM_SKILL_NAME}`;
const TEAM_SKILL_FILE = `${TEAM_SKILL_DIR}/SKILL.md`;
// Agent Zero puts such files from its work folder into every chat outside a project.
const TEAM_INCLUDE_FILE = `/a0/usr/workdir/${TEAM_SKILL_NAME}.promptinclude.md`;
const TEAM_SECRET_LINE = /^\s*(A0_TEAM_[0-9A-F]+)\s*=/iu;
// Agent Zero shows this much of a skill description in every chat.
const DESCRIPTION_LIMIT = 100;

const ROLE_GUIDES = {
  peer: 'Do your own work, and hand a teammate the parts that fit them better.',
  coordinator: 'Split the work, hand each part to the teammate it fits even when you could do it yourself, check what comes back, and give one combined answer.',
  worker: 'Do the work teammates send you and reply with the finished result, not a plan.',
  tool: 'Do exactly the one task you are asked and reply with only its result.'
};

function oneLine(value, maxLength) {
  return String(value || '').replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, maxLength);
}

function teamSecretKey(nodeId) {
  const [kind, id] = String(nodeId || '').split(/:(.*)/su);
  const key = kind === 'remote' ? createHash('sha256').update(id).digest('hex') : id;
  return `A0_TEAM_${key.slice(0, 12).toUpperCase()}`;
}

// Where the source of a link finds its target: by network alias on this computer,
// by web address when the target is remote.
function teammateOrigin(edge, target) {
  if (target?.kind === 'remote') return URL.canParse(target.url) ? new URL(target.url).origin : '';
  const alias = edge?.connection?.aliases?.[target?.id];
  return alias ? `http://${alias}` : '';
}

function teamForNode(topology, nodeId) {
  const nodes = new Map((topology?.nodes || []).map((node) => [node.id, node]));
  const self = nodes.get(nodeId);
  const edges = (topology?.edges || []).filter((edge) => edge?.connection);
  const mates = (list, side) => list.map((edge) => {
    const node = nodes.get(edge[side]);
    return node && !node.missing ? { ...node, origin: teammateOrigin(edge, node) } : null;
  }).filter(Boolean);
  const delegates = mates(edges.filter((edge) => edge.source === nodeId), 'target').filter((mate) => mate.origin);
  const requesters = mates(edges.filter((edge) => edge.target === nodeId), 'source');
  return self && (delegates.length || requesters.length) ? { self, delegates, requesters } : null;
}

function teamDescription({ self, delegates, requesters }) {
  const names = (list) => list.map((mate) => oneLine(mate.label, 40)).join(', ');
  const text = delegates.length
    ? `Your teammates, separate Agent Zeros. Load to delegate to: ${names(delegates)}`
    : `You are a ${self.role}. Load when you get work from: ${names(requesters)}`;
  return text.length > DESCRIPTION_LIMIT ? `${text.slice(0, DESCRIPTION_LIMIT - 3).trimEnd()}...` : text;
}

function teamInstructions(team) {
  const { self, delegates, requesters } = team;
  const mateLine = (mate) => {
    const purpose = oneLine(mate.purpose, 200);
    return `**${oneLine(mate.label, 120)}** (${mate.role})${purpose ? `: ${purpose}` : ''}`;
  };
  const purpose = oneLine(self.purpose, 200);
  const lines = [
    '# Your team',
    '',
    `You are **${oneLine(self.label, 120)}**, a ${self.role}. ${ROLE_GUIDES[self.role] || ROLE_GUIDES.peer}`,
    ...(purpose ? ['', `Your purpose: ${purpose}`] : [])
  ];
  if (delegates.length) {
    lines.push(
      '',
      '## Teammates you can delegate to',
      '',
      ...delegates.flatMap((mate) => [
        `- ${mateLine(mate)}`,
        `  - \`agent_url\`: \`${mate.origin}/a2a/t-§§secret(${teamSecretKey(mate.id)})\``
      ]),
      '',
      'Teammates are separate Agent Zeros, not subordinates: `call_subordinate` never reaches them. Send work with the `a2a_chat` tool. If it is not in your tool list, load the `a2a-chat` skill first. Copy `agent_url` exactly as written, including the secret alias.',
      '',
      '- A teammate sees only your message. Give the goal, the context it needs, and the form of the answer you want.',
      '- It has its own files and tools. Paste what it needs instead of naming a path here.',
      '- Follow-ups to the same `agent_url` continue the conversation; set `reset` to start over.',
      '- Check the reply for gaps, but do not redo work that is done. Say which teammate did it.',
      '- A teammate does one job at a time, so wait for each reply. If a call fails, it is probably busy: do that part yourself and say so.'
    );
  }
  if (requesters.length) {
    lines.push(
      '',
      '## Teammates who can send you work',
      '',
      ...requesters.map((mate) => `- ${mateLine(mate)}`),
      '',
      'Your reply goes back to the teammate who asked. Make it complete on its own.'
    );
  }
  return `${lines.join('\n')}\n`;
}

// Every team file with its text. An empty text means the file should not exist.
function teamFiles(team) {
  if (!team) return { [TEAM_SKILL_FILE]: '', [TEAM_INCLUDE_FILE]: '' };
  const instructions = teamInstructions(team);
  const words = ['team', 'teammate', 'delegate', ...team.delegates.map((mate) => oneLine(mate.label, 60))];
  return {
    [TEAM_SKILL_FILE]: [
      '---',
      `name: ${TEAM_SKILL_NAME}`,
      `description: ${JSON.stringify(teamDescription(team))}`,
      ...(team.delegates.length ? [`triggers: ${JSON.stringify(words)}`] : []),
      '---',
      '',
      instructions
    ].join('\n'),
    [TEAM_INCLUDE_FILE]: team.delegates.length ? instructions : ''
  };
}

// Works on the masked text Agent Zero returns: a kept line keeps its stored value.
function mergeTeamSecrets(text, keepKeys = [], tokens = {}) {
  const keep = new Set(keepKeys);
  const lines = String(text || '').split('\n');
  const kept = lines.filter((line) => {
    const key = line.match(TEAM_SECRET_LINE)?.[1].toUpperCase();
    return !key || (keep.has(key) && !Object.hasOwn(tokens, key));
  });
  const added = Object.entries(tokens).map(([key, token]) => `${key}=${encodeURIComponent(token)}`);
  if (!added.length && kept.length === lines.length) return { text: String(text || ''), changed: false };
  return { text: [...kept.join('\n').trimEnd().split('\n'), ...added].filter((line, index) => line || index).join('\n'), changed: true };
}

module.exports = {
  TEAM_INCLUDE_FILE,
  TEAM_SKILL_DIR,
  TEAM_SKILL_FILE,
  mergeTeamSecrets,
  teamFiles,
  teamForNode,
  teamSecretKey,
  teammateOrigin
};
