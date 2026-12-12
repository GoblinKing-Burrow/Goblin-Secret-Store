export const catalogCases = [
  ['fallback', 'https://record.example/', [], 'https://record.example/'],
  ['explicit', 'https://record.example/', [{ name: 'url', type: 'url', protected: false, value: 'https://field.example/' }], 'https://field.example/'],
  ['empty explicit', 'https://record.example/', [{ name: 'url', type: 'url', protected: false, value: '' }], ''],
  ['empty service', '', [], undefined],
  ['protected exclusion', 'https://record.example/', [{ name: 'hidden', type: 'url', protected: true, value: 'synthetic-hidden' }], 'https://record.example/'],
  ['protected only', '', [{ name: 'hidden', type: 'url', protected: true, value: 'synthetic-hidden' }], undefined],
  ['500 units', 'https://example.test/' + 'u'.repeat(479), [], 'https://example.test/' + 'u'.repeat(479)],
  ['501 units', 'https://example.test/' + 'u'.repeat(480), [], 'https://example.test/' + 'u'.repeat(480)],
  ['duplicates', 'https://fallback.example/', [{ name: 'first', type: 'url', protected: false, value: 'first' }, { name: 'last', type: 'url', protected: false, value: 'last' }], 'last'],
];

export const catalogValue = 'synthetic-only';
export const catalogRecord = ([label, serviceUrl, fields], agentId) => ({
  name: `${label} 🧪`, template: 'token', serviceUrl,
  acl: { mode: 'agents', agents: [agentId], active: true },
  fields: [{ name: '測'.repeat(128), type: 'token', protected: true, value: catalogValue }, ...fields],
});
