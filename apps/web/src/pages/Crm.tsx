/**
 * Sales workspace: daily Work, unqualified Leads, qualified Pipeline and the
 * stable Companies directory.
 * Route: /crm and /crm/:tab. Also serves legacy /companies (→ clients) and
 * /deals (→ pipeline) so old links land on the right tab.
 */
import { useState } from 'react';
import { BarChart3, Building2, KanbanSquare, ListTodo, Plus, Target, Workflow } from 'lucide-react';
import { useNavigate } from '../lib/router';
import { useCan } from '../lib/auth';
import { useT } from '../lib/i18n';
import { Button, PageHeader, Tabs } from '../components/ui';
import { ClientsTab } from '../components/crm/ClientsTab';
import { PipelineTab } from '../components/crm/PipelineTab';
import { WorkTab } from '../components/crm/WorkTab';
import { LeadsTab } from '../components/crm/LeadsTab';
import { NewClientDialog, NewDealDialog, NewLeadDialog } from '../components/crm/dialogs';
import { PlaybooksTab } from '../components/crm/PlaybooksTab';
import { AnalyticsTab } from '../components/crm/AnalyticsTab';
import { NoAccessNotice } from '../components/ModuleGate';
import { TabToolbar } from '../components/views/ViewControls';

type CrmTab = 'work' | 'leads' | 'deals' | 'companies' | 'playbooks' | 'analytics';

function normalizeTab(tab?: string): CrmTab {
  if (tab === 'deals' || tab === 'pipeline') return 'deals';
  if (tab === 'clients' || tab === 'companies') return 'companies';
  if (tab === 'leads') return 'leads';
  if (tab === 'playbooks') return 'playbooks';
  if (tab === 'analytics') return 'analytics';
  return 'work';
}

export function CrmPage({ tab }: { tab?: string }) {
  const t = useT();
  const navigate = useNavigate();
  const can = useCan();
  const active = normalizeTab(tab);

  const canWriteCrm = can('crm.write');
  const canReadDeals = can('deals.read');
  const canWriteDeals = can('deals.write');

  const [newClient, setNewClient] = useState(false);
  const [newLead, setNewLead] = useState(false);
  const [newDeal, setNewDeal] = useState(false);
  const [toolbarSlot, setToolbarSlot] = useState<HTMLDivElement | null>(null);

  const go = (next: CrmTab) => navigate(`/crm/${next}`);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <PageHeader
        title={t('crm.title')}
        subtitle={
          active === 'work' ? t('crm.workHint')
            : active === 'leads' ? t('crm.leadsHint')
              : active === 'deals' ? (canReadDeals ? t('deals.subtitle') : '')
                : active === 'playbooks' ? t('crm.playbooksHint')
                : active === 'analytics' ? t('crm.analyticsHint')
                : t('crm.subtitle')
        }
        actions={
          <div className="flex items-center gap-2">
            {active === 'leads' && canWriteCrm && (
              <Button size="sm" onClick={() => setNewLead(true)}>
                <Plus size={14} /> {t('crm.newLead')}
              </Button>
            )}
            {active === 'deals' && canWriteDeals && (
              <Button size="sm" onClick={() => setNewDeal(true)}>
                <Plus size={14} /> {t('crm.newDeal')}
              </Button>
            )}
            {active === 'companies' && canWriteCrm && (
              <Button size="sm" onClick={() => setNewClient(true)}>
                <Plus size={14} /> {t('crm.newClient')}
              </Button>
            )}
          </div>
        }
      />

      {/* One line: the tabs, then the open tab's own search and actions in
          the slot (each tab portals them there); filters float at the bottom. */}
      <TabToolbar onSlot={setToolbarSlot}>
        <Tabs<CrmTab>
          value={active}
          onChange={go}
          tabs={[
            { key: 'work', label: t('crm.tabWork'), icon: <ListTodo size={15} /> },
            { key: 'leads', label: t('crm.tabLeads'), icon: <Target size={15} /> },
            ...(canReadDeals
              ? [{ key: 'deals' as const, label: t('crm.tabPipeline'), icon: <KanbanSquare size={15} /> }]
              : []),
            { key: 'companies', label: t('crm.tabCompanies'), icon: <Building2 size={15} /> },
            { key: 'playbooks', label: t('crm.tabPlaybooks'), icon: <Workflow size={15} /> },
            { key: 'analytics', label: t('crm.tabAnalytics'), icon: <BarChart3 size={15} /> },
          ]}
        />
      </TabToolbar>

      {active === 'work' && <WorkTab toolbarSlot={toolbarSlot} />}
      {active === 'leads' && <LeadsTab toolbarSlot={toolbarSlot} />}
      {/*
        * The route is /crm/:tab, so /crm/deals clears the route's crm.read check
        * and would otherwise render the pipeline to a role that cannot read one.
        */}
      {active === 'deals' && (canReadDeals ? <PipelineTab /> : <NoAccessNotice />)}
      {active === 'companies' && <ClientsTab onNewClient={() => setNewClient(true)} toolbarSlot={toolbarSlot} />}
      {active === 'playbooks' && <PlaybooksTab />}
      {active === 'analytics' && <AnalyticsTab />}

      {/*
        * Mounted only while open: each of these runs its own lookups
        * (companies, deal stages, projects) the moment it mounts, so keeping
        * them alive pulled those payloads on every CRM tab that never shows them.
        */}
      {newClient && (
        <NewClientDialog
          open
          onClose={() => setNewClient(false)}
          onCreated={(c) => navigate(`/companies/${c.id}`)}
        />
      )}
      {newLead && (
        <NewLeadDialog
          open
          onClose={() => setNewLead(false)}
          onCreated={(lead) => navigate(`/leads/${lead.id}`)}
        />
      )}
      {canWriteDeals && newDeal && <NewDealDialog open onClose={() => setNewDeal(false)} />}
    </div>
  );
}
