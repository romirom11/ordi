import { describe, expect, it } from 'vitest';
import { currentPage, pageIdentity, registerPage, unregisterPage, type PageEntry } from './pageStack';

const project: PageEntry = { id: 'project', layer: 'page', page: { entityType: 'project', entityId: 'p1', label: 'WEB Website' } };
const item: PageEntry = { id: 'item', layer: 'panel', page: { entityType: 'content_item', entityId: 'c1', label: 'Spring sale teaser' } };
const brand: PageEntry = { id: 'brand', layer: 'panel', page: { entityType: 'content_brand', entityId: 'b1', label: 'Lumen Studio' } };

describe('the record the assistant is told about', () => {
  it('is the publication while its card is open, and nothing once it closes on a page with no record', () => {
    let list = registerPage([], item);
    expect(currentPage(list)).toEqual(item.page);
    list = unregisterPage(list, item.id);
    expect(currentPage(list)).toBeNull();
  });

  it('goes back to the page underneath when a panel over it closes', () => {
    let list = registerPage([], project);
    list = registerPage(list, item);
    expect(currentPage(list)).toEqual(item.page);
    list = unregisterPage(list, item.id);
    expect(currentPage(list)).toEqual(project.page);
  });

  it('is the panel even when the panel registered first, as a link that opens both does', () => {
    const list = registerPage(registerPage([], item), project);
    expect(currentPage(list)).toEqual(item.page);
  });

  it('is the newest of two panels, then the older one', () => {
    let list = registerPage(registerPage([], brand), item);
    expect(currentPage(list)).toEqual(item.page);
    list = unregisterPage(list, item.id);
    expect(currentPage(list)).toEqual(brand.page);
  });

  it('follows a renamed record without lifting it over a panel opened after it', () => {
    let list = registerPage(registerPage([], brand), item);
    const renamed = { ...brand, page: { ...brand.page, label: 'Lumen' } };
    list = registerPage(list, renamed);
    expect(currentPage(list)).toEqual(item.page);
    list = unregisterPage(list, item.id);
    expect(currentPage(list)).toEqual(renamed.page);
  });

  it('is the list a page shows, over the page itself and under a panel', () => {
    const tasks: PageEntry = { id: 'tasks', layer: 'list', page: { view: 'project_tasks', project: { id: 'p1', label: 'WEB Website' }, filters: [] } };
    // A child's effects run before its parent's: the list registers first.
    let list = registerPage(registerPage([], tasks), project);
    expect(currentPage(list)).toEqual(tasks.page);
    list = registerPage(list, item);
    expect(currentPage(list)).toEqual(item.page);
    list = unregisterPage(unregisterPage(list, item.id), tasks.id);
    expect(currentPage(list)).toEqual(project.page);
    // Another filter is the same list; another project's tasks are not.
    const narrowed = { ...tasks.page, filters: [{ name: 'due', value: 'overdue' }] };
    expect(pageIdentity(narrowed)).toBe(pageIdentity(tasks.page));
    expect(pageIdentity(project.page)).not.toBe(pageIdentity(tasks.page));
    expect(pageIdentity(null)).toBe('');
  });

  it('ignores an entry that is not there', () => {
    const list = registerPage([], project);
    expect(unregisterPage(list, 'gone')).toBe(list);
  });
});
