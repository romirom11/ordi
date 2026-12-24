import { describe, expect, it } from 'vitest';
import { matchSkills, slashQuery, typedSkills } from './slash';

const skill = (id: string, name: string, description = '') => ({ id, name, description });
const skills = [
  skill('1', 'Weekly review', 'What is overdue and what is next'),
  skill('2', 'Weekly review of deals'),
  skill('3', 'Огляд воронки', 'Угоди без наступного кроку'),
  skill('4', 'Overdue invoices', 'A weekly reminder list'),
];
const ids = (list: { id: string }[]) => list.map((s) => s.id);

describe('slashQuery', () => {
  it('is what follows a leading slash on one line', () => {
    expect(slashQuery('/')).toBe('');
    expect(slashQuery('/week')).toBe('week');
    expect(slashQuery('see /week')).toBeNull();
    expect(slashQuery('/week\nand more')).toBeNull();
    expect(slashQuery('')).toBeNull();
  });
});

describe('matchSkills', () => {
  it('lists all for nothing typed', () => { expect(ids(matchSkills(skills, ' '))).toEqual(['1', '2', '3', '4']); });
  it('finds words in the name or the description, names first', () => {
    expect(ids(matchSkills(skills, 'overdue'))).toEqual(['4', '1']);
    expect(ids(matchSkills(skills, 'weekly'))).toEqual(['1', '2', '4']);
    expect(ids(matchSkills(skills, 'review deals'))).toEqual(['2']);
  });
  it('puts the exact name above a longer one', () => {
    expect(ids(matchSkills([skills[1]!, skills[0]!], 'weekly review'))).toEqual(['1', '2']);
  });
  it('ignores case in Ukrainian too', () => { expect(ids(matchSkills(skills, 'ОГЛЯД'))).toEqual(['3']); });
  it('finds nothing for other text', () => { expect(matchSkills(skills, 'crm/deals')).toEqual([]); });
});

describe('typedSkills', () => {
  it('takes the longest name and leaves the rest as details', () => {
    expect(typedSkills(skills, '/weekly review of deals for Acme')).toEqual({ skills: [skills[1]], details: 'for Acme' });
    expect(typedSkills(skills, '/Weekly review only ORD')).toEqual({ skills: [skills[0]], details: 'only ORD' });
    expect(typedSkills(skills, '/огляд воронки')).toEqual({ skills: [skills[2]], details: '' });
  });
  it('keeps details of several lines', () => {
    expect(typedSkills(skills, '/weekly review\nonly ORD\nshort')?.details).toBe('only ORD\nshort');
  });
  it('needs a space or the end after the name: a path or a longer word names no skill', () => {
    const paths = [skill('p', 'projects'), ...skills];
    for (const text of ['/projects/ORD', '/projects?tab=1', '/projects-old', '/weekly reviewers', '/weekly review: only ORD']) expect(typedSkills(paths, text)).toBeNull();
    expect(typedSkills(paths, '/projects ORD')?.skills[0]!.id).toBe('p');
    expect(typedSkills(skills, 'weekly review')).toBeNull();
    expect(typedSkills(skills, '/unknown')).toBeNull();
  });
  it('gives every skill of one name, for the person to choose', () => {
    expect(typedSkills([skill('a', 'Plan'), skill('b', 'plan'), skill('c', 'Plan B')], '/plan for today')).toEqual({ skills: [skill('a', 'Plan'), skill('b', 'plan')], details: 'for today' });
  });
});
