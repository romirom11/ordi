/**
 * The guided start of a brand (plan 2026-12-24-004, R4): its name, the
 * network it posts on with the handle, and the project that decides who sees
 * it. The brand, its first account and one general rubric are created
 * together, so the next thing a person does is write.
 *
 * The project is picked when there is one to pick, and someone who may
 * create projects can have one made for the brand: an empty workspace has
 * none, and that was the first wall a new user hit.
 */
import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Plus } from 'lucide-react';
import type { MeResponse } from '@ordi/shared';
import { api, ApiError } from '../../lib/api';
import { useCan } from '../../lib/auth';
import { useT, useLocale } from '../../lib/i18n';
import { useContentNetworks, type ContentBrand } from '../../lib/queries';
import type { ProjectOption } from '../../lib/projectRoles';
import { Button, Input, Skeleton, cn } from '../ui';
import { SearchSelect } from '../SearchSelect';
import { Dialog, DialogBody, DialogFooter, toast } from '../overlays';
import { CONTENT_LANGUAGES } from './BrandPanel';
import { NetworkIcon } from './shared';
import { Field } from './ItemDetails';
import { projectKeys, tidyHandle } from './compose';
import { fill } from './i18n';
import './composeI18n';

const NEW_PROJECT = '__new__';
const DEFAULT_COLOR = '#6b7280';

interface ProjectTypeLite { id: string; requiresClient: boolean; isDefault?: boolean }

/** A project for the brand, under the first key that is free. */
async function createProjectFor(name: string, taken: string[], noKey: string): Promise<string> {
  const types = (await api.get<{ data: ProjectTypeLite[] }>('/project-types')).data.filter((ty) => !ty.requiresClient);
  const type = types.find((ty) => ty.isDefault) ?? types[0];
  // A key of a project this person cannot see is taken too: the API says so, and the next one is tried.
  for (const key of projectKeys(name, taken).slice(0, 8)) {
    try {
      return (await api.post<{ id: string }>('/projects', { name, key, projectTypeId: type?.id })).id;
    } catch (e) {
      if (!(e instanceof ApiError) || !/already in use/.test(e.message)) throw e;
    }
  }
  throw new Error(noKey);
}

export function BrandStart({ open, onClose, projects, allProjects, loadingProjects, writing, onCreated }: {
  open: boolean;
  onClose: () => void;
  /** Projects this person may create a brand in. */
  projects: ProjectOption[];
  /** Every project they see: their keys are taken. */
  allProjects: ProjectOption[];
  /** They are still being read: nothing is chosen for the person yet. */
  loadingProjects: boolean;
  /** Opened to write a post: creating goes on to the composer. */
  writing: boolean;
  onCreated: (brand: ContentBrand) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const qc = useQueryClient();
  const mayCreateProject = useCan()('projects.create');
  const networks = useContentNetworks();
  const [name, setName] = useState('');
  const [networkId, setNetworkId] = useState<string | null>(null);
  const [handle, setHandle] = useState('');
  const [projectId, setProjectId] = useState('');
  const [more, setMore] = useState(false);
  const [color, setColor] = useState(DEFAULT_COLOR);
  const [language, setLanguage] = useState<string>(() => ((CONTENT_LANGUAGES as readonly string[]).includes(locale) ? locale : 'uk'));

  useEffect(() => {
    if (!open || projectId || loadingProjects) return;
    // One project to choose is no choice; none, and a new one is the way in.
    if (projects.length === 1) setProjectId(projects[0]!.id);
    else if (!projects.length && mayCreateProject) setProjectId(NEW_PROJECT);
  }, [open, projectId, projects, loadingProjects, mayCreateProject]);

  const list = networks.data ?? [];
  const network = list.find((n) => n.id === networkId);
  const account = network && handle.trim() ? { networkId: network.id, ...tidyHandle(network.kind, handle) } : null;

  // A project made for a brand that then failed to save is used by the next try, not made twice.
  const [madeProject, setMadeProject] = useState<{ id: string; name: string } | null>(null);
  const create = useMutation({
    mutationFn: async () => {
      let target = projectId;
      if (projectId === NEW_PROJECT) {
        target = madeProject?.id ?? await createProjectFor(name.trim(), allProjects.map((p) => p.key ?? ''), t('content.start.noKey'));
        setMadeProject({ id: target, name: name.trim() });
        qc.invalidateQueries({ queryKey: ['projects'] });
      }
      const brand = await api.post<ContentBrand>('/content/brands', {
        name: name.trim(), projectId: target, color, language,
        rubrics: [{ name: t('content.start.rubric') }],
        ...(account ? { accounts: [account] } : {}),
      });
      return { brand, target };
    },
    onSuccess: ({ brand, target }) => {
      if (projectId === NEW_PROJECT) {
        // The creator is the new project's admin; /me's memberships predate it.
        qc.setQueryData<MeResponse>(['me'], (me) => (me ? {
          ...me, projectMemberships: [...me.projectMemberships.filter((m) => m.projectId !== target), { projectId: target, role: 'admin', canWriteTasks: true }],
        } : me));
        qc.invalidateQueries({ queryKey: ['me'] });
      }
      qc.setQueryData<ContentBrand[]>(['content-brands'], (all) => (all ? [...all.filter((b) => b.id !== brand.id), brand] : all));
      qc.invalidateQueries({ queryKey: ['content-brands'] });
      toast(t('content.created'));
      setName(''); setHandle(''); setNetworkId(null); setProjectId(''); setColor(DEFAULT_COLOR); setMore(false); setMadeProject(null);
      onCreated(brand);
    },
    onError: (e) => toast.error(e instanceof Error && e.message ? e.message : t('content.saveFailed')),
  });

  const options = useMemo(() => [
    ...projects.map((p) => ({ value: p.id, label: p.name, hint: p.key ?? undefined })),
    ...(mayCreateProject ? [{
      value: NEW_PROJECT, icon: <Plus size={13} />,
      label: name.trim() ? fill(t('content.start.newProject'), { name: name.trim() }) : t('content.start.newProjectBare'),
    }] : []),
  ], [projects, mayCreateProject, name, t]);
  // Writing needs an account; a brand on its own can get one later.
  const ready = !!name.trim() && !!projectId && (!writing || !!account) && !create.isPending;

  return (
    <Dialog open={open} onClose={onClose} title={writing ? t('content.start.title') : t('content.newBrand')} width={480}>
      <DialogBody space="loose" onSubmit={(e) => { e.preventDefault(); if (ready) create.mutate(); }}>
        <p className="text-xs text-muted-foreground">{t('content.start.hint')}</p>
        <Field label={t('content.start.brandName')}>
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoFocus placeholder={t('content.start.brandPlaceholder')} />
        </Field>
        <div>
          <span className="mb-1.5 block text-xs font-medium text-muted-foreground" id="brand-start-where">{t('content.start.where')}</span>
          {networks.isLoading ? <Skeleton className="h-8 w-full" /> : (
            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-labelledby="brand-start-where">
              {list.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  role="radio"
                  aria-checked={n.id === networkId}
                  onClick={() => setNetworkId(n.id)}
                  className={cn(
                    'inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-[13px] transition-colors duration-150',
                    n.id === networkId ? 'border-primary bg-primary/10 text-foreground' : 'border-input text-muted-foreground hover:border-border-strong hover:bg-muted/50 hover:text-foreground',
                  )}
                >
                  <NetworkIcon kind={n.kind} size={14} /> {n.name}
                </button>
              ))}
            </div>
          )}
          {network && (
            <Input
              className="mt-2"
              value={handle}
              onChange={(e) => setHandle(e.target.value)}
              maxLength={200}
              aria-label={fill(t('content.start.handleOf'), { network: network.name })}
              placeholder={t('content.start.handlePlaceholder')}
              autoFocus
            />
          )}
        </div>
        <Field label={t('content.start.project')} hint={t('content.start.projectHint')}>
          <SearchSelect
            className="w-full"
            value={projectId}
            onChange={setProjectId}
            placeholder={t('content.pickProject')}
            ariaLabel={t('content.project')}
            options={options}
          />
        </Field>
        <div>
          <button
            type="button"
            onClick={() => setMore((v) => !v)}
            aria-expanded={more}
            className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground"
          >
            <ChevronRight size={13} aria-hidden className={cn('transition-transform duration-150', more && 'rotate-90')} /> {t('content.start.more')}
          </button>
          {more && (
            <div className="mt-2 flex items-end gap-3">
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-muted-foreground">{t('content.color')}</span>
                <input type="color" value={color} onChange={(e) => setColor(e.target.value)} className="h-8 w-12 cursor-pointer rounded-md border border-input bg-transparent p-0.5" />
              </label>
              <Field label={t('content.language')} className="flex-1">
                <SearchSelect
                  className="w-full"
                  value={language}
                  onChange={setLanguage}
                  ariaLabel={t('content.language')}
                  options={CONTENT_LANGUAGES.map((l) => ({ value: l, label: t(`content.lang.${l}`, l) }))}
                />
              </Field>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button type="button" size="sm" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" size="sm" variant="primary" disabled={!ready}>{t(writing ? 'content.start.createAndWrite' : 'content.start.create')}</Button>
        </DialogFooter>
      </DialogBody>
    </Dialog>
  );
}
