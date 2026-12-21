import { RoleApprovals } from './RoleApprovals';
import { useEffect } from 'react';
import { Heading } from './components';
import MembershipsPage from './MembershipsPage';
import { useRouteTab } from './routing';
import { SubscriptionsPage } from './WorkspacePages';
import { TabPanel, Tabs } from './ui-layout';
import type { Api, Job, Notify, Page, Settings, SubscriptionEvent } from './types';

export default function MemberManagementPage({
  settings,
  api,
  notify,
  created,
  demo,
  events,
  refresh,
  navigate,
  openJob,
  review,
  ignore,
  busy,
  focusMember,
  onFocusConsumed,
}: {
  settings: Settings;
  api: Api;
  notify: Notify;
  created: (job: Job) => void;
  demo: boolean;
  events: SubscriptionEvent[];
  refresh: () => void;
  navigate: (page: Page) => void;
  openJob: (id: string) => void;
  review: (event: SubscriptionEvent) => void;
  ignore: (event: SubscriptionEvent) => void;
  busy: boolean;
  focusMember?: {
    id: string;
    username: string;
    tier_id?: string;
    stripe_price_review_event_id?: string;
    key: number;
  };
  onFocusConsumed?: (key: number) => void;
}) {
  const [tab, setTab] = useRouteTab('memberships');
  useEffect(() => {
    if (focusMember) setTab('accounts');
  }, [focusMember?.key]);
  const attention = events.filter((event) => ['pending', 'failed'].includes(event.status)).length;
  return (
    <div className="page-stack">
      <Heading
        title="Memberships"
        description="Manage paid and complimentary access and review membership changes."
      />
      {!demo && settings.new_subscriber_source === 'mee6_roles' && (
        <RoleApprovals api={api} refresh={refresh} notify={notify} />
      )}
      <Tabs
        id="member-management"
        label="Membership sections"
        tabs={[
          { id: 'accounts', label: 'Accounts & access' },
          { id: 'events', label: 'Events', count: attention },
        ]}
        value={tab}
        onChange={setTab}
      />
      <TabPanel id="member-management" tabId="accounts" active={tab === 'accounts'}>
        <MembershipsPage
          settings={settings}
          api={api}
          notify={notify}
          created={created}
          openJob={openJob}
          initialMember={focusMember}
          handoffKey={focusMember?.key}
          onInitialMemberApplied={
            focusMember ? () => onFocusConsumed?.(focusMember.key) : undefined
          }
          active={tab === 'accounts'}
          embedded
        />
      </TabPanel>
      <TabPanel id="member-management" tabId="events" active={tab === 'events'}>
        <SubscriptionsPage
          mee6={settings.new_subscriber_source === 'mee6_roles'}
          events={events}
          refresh={refresh}
          navigate={navigate}
          openJob={openJob}
          review={review}
          ignore={ignore}
          busy={busy}
          embedded
        />
      </TabPanel>
    </div>
  );
}
