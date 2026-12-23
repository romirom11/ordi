import { expect, it } from 'vitest';
import { UNNAMED, namedFilters, pickedFilters } from './listFilters';

const dims = [{ key: 'owner', options: [{ key: 'u1', label: 'Olena', selected: true }, { key: 'u2', label: 'Marko', selected: false }] }];

it('tells the picked values by name and id, and the search text', () => {
  expect(pickedFilters(dims, ' acme ', { owner: 'u1', company: '' })).toEqual([{ name: 'owner', value: 'Olena', key: 'u1' }, { name: 'search', value: 'acme' }]);
});

it('still tells a filter whose record the page cannot name', () => {
  expect(pickedFilters([{ key: 'owner', options: [] }], '', { owner: 'gone' })).toEqual([{ name: 'owner', value: UNNAMED, key: 'gone' }]);
  expect(namedFilters('label', ['l1', 'l2'], (id) => (id === 'l1' ? 'urgent' : undefined))).toEqual([{ name: 'label', value: 'urgent', key: 'l1' }, { name: 'label', value: UNNAMED, key: 'l2' }]);
});
