/**
 * Content (plan 2026-11-30-001). Five tabs:
 * - the Plan (U3) at /content: the calendar and day list of publications,
 *   with a publication's card at /content?item=<id>, which notifications
 *   link to;
 * - To publish at /content/publish: what is approved and due, to publish by
 *   hand (plan 2026-12-24-004, U3). Not offered to a guest of a project;
 * - Ideas (U5) at /content/ideas: the idea bank beside the rubric balance,
 *   with an idea's panel at /content/ideas?idea=<id>;
 * - Brands (U1) at /content/brands: every brand the reader can see, with
 *   its project and accounts; a brand opens in a side panel at
 *   /content/brands/:id, which an Inbox proposal links to as well;
 * - Media (U6) at /content/media: the brands' media library, an asset in a
 *   side panel at /content/media/:id. Not offered to a guest of a project.
 */
import { useState } from 'react';
import { CalendarDays, Image as ImageIcon, Lightbulb, Link2, Megaphone, Plus, Search, Send, Tag } from 'lucide-react';
import { useT } from '../lib/i18n';
import { useNavigate } from '../lib/router';
import { useContentBrands, type ContentBrand } from '../lib/queries';
import { useAssistantList } from '../components/assistant/AssistantContext';
import { oneFilter } from '../components/assistant/listFilters';
import { Breadcrumbs, Button, EmptyState, PageHeader, Skeleton, Tabs } from '../components/ui';
import { BrandPanel } from '../components/content/BrandPanel';
import { BrandStart } from '../components/content/BrandStart';
import { BrandDot, NetworkIcon, useBrandProjects } from '../components/content/shared';
import { fill } from '../components/content/i18n';
import { ContentPlan, writableBrands } from '../components/content/ContentPlan';
import { IdeasView } from '../components/content/IdeasView';
import { MediaLibrary } from '../components/content/MediaLibrary';
import { ToPublish } from '../components/content/ToPublish';
import { ReviewLinksDialog } from '../components/content/ReviewLinks';
import { AssetPanel } from '../components/content/AssetPanel';
import { TabToolbar, ToolbarPortal, ToolbarSearch } from '../components/views/ViewControls';
import { useCan } from '../lib/auth';
import '../components/content/planI18n';
import '../components/content/ideasI18n';
import '../components/content/mediaI18n';
import '../components/content/publishI18n';
import '../components/content/reviewI18n';

type ContentTab = 'plan' | 'publish' | 'ideas' | 'brands' | 'media';

const TAB_PATHS: Record<ContentTab, string> = { plan: '/content', publish: '/content/publish', ideas: '/content/ideas', brands: '/content/brands', media: '/content/media' };

export function ContentPage({ brandId, assetId, tab = 'plan' }: { brandId?: string; assetId?: string; tab?: ContentTab }) {
  const t = useT();
  const navigate = useNavigate();
  // The media library is the team's: a guest of a project (no projects.read) has none (U6).
  const can = useCan();
  const library = can('projects.read');
  const brands = useContentBrands();
  // The guided start of a brand: from the Brands tab, or to write the first post.
  const [starting, setStarting] = useState<null | 'brand' | 'write'>(null);
  const [creatingItem, setCreatingItem] = useState(false);
  const [clientLinks, setClientLinks] = useState(false);
  const [firstAccount, setFirstAccount] = useState<string | null>(null);
  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null);
  const [brandQuery, setBrandQuery] = useState('');
  // A brand is created in a project where the user is a member or admin; a
  // guest of a project reads its brands but never creates one. Someone who may
  // create projects can start with none (BrandStart).
  const { projects: targets, all: allProjects, loading: projectsLoading } = useBrandProjects('member');
  const mayCreate = targets.length > 0 || (library && can('projects.create'));
  const list = brands.data ?? [];
  // The idea bank is working material: a guest's brands carry no rubrics, and no ideas.
  const seesIdeas = list.some((b) => b.rubrics !== undefined);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title={t('nav.content')}
        subtitle={tab === 'plan' ? t('content.planSubtitle') : tab === 'publish' ? t('content.publish.subtitle') : tab === 'ideas' ? t('content.ideasSubtitle') : tab === 'media' ? t('content.media.subtitle') : t('content.subtitle')}
        breadcrumbs={<Breadcrumbs items={[{ label: t('nav.content') }]} />}
        actions={
          // The one primary action of the tab, as CRM's New deal.
          tab === 'plan' ? (writableBrands(list).length > 0 && (
            <>
              <Button size="sm" variant="outline" onClick={() => setClientLinks(true)}><Link2 size={14} /> {t('content.links.open')}</Button>
              <Button size="sm" onClick={() => setCreatingItem(true)}><Plus size={14} /> {t('content.newItem')}</Button>
            </>
          )) : tab === 'brands' ? (mayCreate && (
            <Button size="sm" onClick={() => setStarting('brand')}><Plus size={14} /> {t('content.newBrand')}</Button>
          )) : undefined
        }
      />
      {/* The plan's date navigation renders in this line's slot (ContentPlan's toolbarSlot). */}
      <TabToolbar onSlot={setToolbarSlot}>
        <Tabs<ContentTab>
          className="py-1 [&_button]:shrink-0 [&_button]:whitespace-nowrap"
          value={tab}
          onChange={(next) => navigate(TAB_PATHS[next])}
          tabs={[
            { key: 'plan', label: t('content.tab.plan'), icon: <CalendarDays size={15} /> },
            ...(library ? [{ key: 'publish' as const, label: t('content.tab.publish'), icon: <Send size={15} /> }] : []),
            ...(seesIdeas || tab === 'ideas' ? [{ key: 'ideas' as const, label: t('content.tab.ideas'), icon: <Lightbulb size={15} /> }] : []),
            { key: 'brands', label: t('content.tab.brands'), icon: <Tag size={15} /> },
            ...(library ? [{ key: 'media' as const, label: t('content.tab.media'), icon: <ImageIcon size={15} /> }] : []),
          ]}
        />
      </TabToolbar>

      {tab === 'plan' ? (
        <ContentPlan
          brands={list} brandsLoading={brands.isLoading} creating={creatingItem} onCreating={setCreatingItem}
          accountId={firstAccount} onStart={mayCreate ? () => setStarting('write') : undefined} toolbarSlot={toolbarSlot}
        />
      ) : tab === 'publish' ? (
        <ToPublish brands={list} />
      ) : tab === 'ideas' ? (
        <IdeasView brands={list} brandsLoading={brands.isLoading} toolbarSlot={toolbarSlot} />
      ) : tab === 'media' ? (
        library
          ? <MediaLibrary brands={list} onOpen={(id) => navigate(`/content/media/${id}`)} toolbarSlot={toolbarSlot} />
          : <p className="p-4 text-sm text-muted-foreground">{t('content.media.loadFailed')}</p>
      ) : (
        <BrandList
          brands={list}
          loading={brands.isLoading}
          failed={brands.isError}
          query={brandQuery}
          onQuery={setBrandQuery}
          toolbarSlot={toolbarSlot}
          mayCreate={mayCreate}
          onCreate={() => setStarting('brand')}
          onOpen={(id) => navigate(`/content/brands/${id}`)}
        />
      )}

      <ReviewLinksDialog open={clientLinks} onClose={() => setClientLinks(false)} brands={writableBrands(list)} />
      <BrandPanel brandId={brandId ?? null} onClose={() => navigate('/content/brands')} />
      {library && <AssetPanel assetId={assetId ?? null} onClose={() => navigate('/content/media')} />}
      <BrandStart
        open={starting !== null}
        writing={starting === 'write'}
        onClose={() => setStarting(null)}
        projects={targets}
        allProjects={allProjects}
        loadingProjects={projectsLoading}
        onCreated={(brand) => {
          const write = starting === 'write';
          setStarting(null);
          if (write) {
            setFirstAccount(brand.accounts[0]?.id ?? null);
            setCreatingItem(true);
          } else navigate(`/content/brands/${brand.id}`);
        }}
      />
    </div>
  );
}

/** Every brand the reader can see, with the search in the tab line as on the other tabs. */
function BrandList({ brands, loading, failed, query, onQuery, toolbarSlot, mayCreate, onCreate, onOpen }: {
  brands: ContentBrand[]; loading: boolean; failed: boolean;
  query: string; onQuery: (q: string) => void; toolbarSlot: HTMLElement | null;
  mayCreate: boolean; onCreate: () => void; onOpen: (id: string) => void;
}) {
  const t = useT();
  useAssistantList({ view: 'content_brands', filters: oneFilter('search', query.trim()) });
  const needle = query.trim().toLowerCase();
  // The name, the project and the handles: what a person remembers a brand by.
  const shown = needle
    ? brands.filter((b) => [b.name, b.project.name, b.project.key, ...b.accounts.map((a) => a.handle)]
      .some((v) => (v ?? '').toLowerCase().includes(needle)))
    : brands;
  return (
    <>
      {brands.length > 0 && (
        <ToolbarPortal slot={toolbarSlot}>
          <div className="tab-strip-end flex items-center gap-3">
            <ToolbarSearch value={query} onChange={onQuery} placeholder={t('content.searchBrands')} />
          </div>
        </ToolbarPortal>
      )}
      <div className="p-4">
        {loading ? (
          <div className="space-y-2">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-14 w-full" />)}</div>
        ) : failed ? (
          <p className="text-sm text-destructive">{t('content.loadFailed')}</p>
        ) : brands.length === 0 ? (
          <EmptyState
            icon={<Megaphone size={20} />}
            title={t('content.empty')}
            hint={mayCreate ? t('content.emptyHint') : t('content.emptyGuestHint')}
            action={mayCreate ? <Button size="sm" onClick={onCreate}><Plus size={14} /> {t('content.newBrand')}</Button> : undefined}
          />
        ) : shown.length === 0 ? (
          <EmptyState icon={<Search size={20} />} title={t('content.noBrandMatch')} />
        ) : (
          <div className="divide-y divide-border rounded-lg border border-border bg-card">
            {shown.map((b) => <BrandRow key={b.id} brand={b} onOpen={() => onOpen(b.id)} />)}
          </div>
        )}
      </div>
    </>
  );
}

function BrandRow({ brand: b, onOpen }: { brand: ContentBrand; onOpen: () => void }) {
  const t = useT();
  const accounts = b.accounts.filter((a) => !a.archived);
  const rubrics = (b.rubrics ?? []).filter((r) => !r.archived);
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors duration-150 hover:bg-muted/50"
    >
      <BrandDot color={b.color} size={12} />
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-[13px] font-medium">{b.name}</span>
          <span className="shrink-0 font-mono text-[11px] text-faint">{b.project.key}</span>
          <span className="truncate text-xs text-muted-foreground">{b.project.name}</span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {accounts.length === 0
            ? <span className="text-faint">{t('content.noAccounts')}</span>
            : accounts.map((a) => (
              <span key={a.id} className="flex items-center gap-1" title={a.network.name}>
                <NetworkIcon kind={a.network.kind} size={12} />
                {a.handle}
              </span>
            ))}
        </div>
      </div>
      {b.rubrics && <span className="shrink-0 text-xs text-faint">{fill(t('content.rubricCount'), { n: rubrics.length })}</span>}
    </button>
  );
}
