import { test, expect, navigate } from '../e2e/media-admin-fixtures';
import { completeMigrationWizard } from '../e2e/fixtures';

for (const scenario of ['100 exact Jellyfin usernames', 'Approve one unmatched account']) {
  test('bdc7d6b · ' + scenario, async ({ page, admin }, info) => {
    const { store } = admin.app.jellyport;
    const { users, played } = admin.servers;
    const policy = { IsDisabled: false, IsAdministrator: false };
    const exact = Array.from({ length: 100 }, (_, index) => {
      const name = 'member' + String(index + 1).padStart(3, '0');
      users.jellyfin.push({
        Id: 'j-' + name,
        Name: name,
        Policy: { ...policy },
        Configuration: {},
      });
      played['e-' + name] = new Set(['1']);
      return { Id: 'e-' + name, Name: name, Policy: { ...policy } };
    });
    users.emby = [
      { Id: 'e-approve', Name: 'guestapprove', Policy: { ...policy } },
      { Id: 'e-skip', Name: 'guestskip', Policy: { ...policy } },
      ...exact,
    ];
    played['e-approve'] = new Set(['2']);
    const bulk = scenario.startsWith('100');
    await page.goto('/#/overview');
    await expect(page.getByRole('heading', { level: 1, name: 'Overview' })).toBeVisible();
    const counter = await page.evaluateHandle(() => {
      const actions: string[] = [];
      document.addEventListener(
        'click',
        (event) => {
          const element = event.target as Element;
          if (element.closest('button, a, summary')) actions.push('click');
          else if (element.matches('input[type=checkbox],input[type=radio]'))
            actions.push('toggle');
        },
        true,
      );
      document.addEventListener(
        'change',
        (event) => {
          if (event.target instanceof HTMLSelectElement) actions.push('select');
        },
        true,
      );
      let lastField: Element | null = null;
      document.addEventListener(
        'focusout',
        () => {
          lastField = null;
        },
        true,
      );
      document.addEventListener(
        'input',
        (event) => {
          const element = event.target as Element;
          if (
            element.matches('textarea,input:not([type=checkbox]):not([type=radio])') &&
            element !== lastField
          ) {
            actions.push('fill');
            lastField = element;
          }
        },
        true,
      );
      return actions;
    });
    await navigate(page, 'Migrate users');
    const navigation = (await counter.jsonValue()).length;
    await expect(page.getByRole('checkbox', { name: 'Use saved Emby snapshot' })).not.toBeChecked();
    if (bulk) {
      await page.getByRole('searchbox', { name: 'Search Emby users' }).fill('member');
      await page.getByRole('combobox', { name: 'Emby users per page' }).selectOption('50');
      const all = page.getByRole('checkbox', { name: 'Select all visible Emby users' });
      await all.check();
      await page.getByRole('button', { name: 'Next page', exact: true }).click();
      await all.check();
    } else {
      await page.getByRole('checkbox', { name: 'Select guestapprove', exact: true }).check();
    }
    const selected = bulk ? 100 : 1;
    await page
      .getByRole('button', { name: 'Preview migration (' + selected + ')', exact: true })
      .click();
    const review = page.getByRole('dialog', { name: 'Review your migration' });
    await completeMigrationWizard(review);
    const accepted = page.waitForResponse(
      (r) => new URL(r.url()).pathname === '/api/migrations' && r.request().method() === 'POST',
    );
    await review.getByRole('button', { name: 'Start migration', exact: true }).click();
    const response = await accepted;
    expect(response.status()).toBe(202);
    const { id } = await response.json();
    const actions = await counter.jsonValue();
    const result = {
      scenario,
      device: info.project.name,
      fromOverview: actions.length,
      fromMigrate: actions.length - navigation,
      actions,
    };
    console.log(JSON.stringify(result));
    await info.attach('Administrator actions', {
      body: JSON.stringify(result),
      contentType: 'application/json',
    });
    const ids = store.migrationSources(id)!.ids;
    expect(ids.sort()).toEqual(bulk ? exact.map((u) => u.Id).sort() : ['e-approve']);
    expect(store.jobCount()).toBe(1);
    await expect.poll(() => store.activeJobCount(), { timeout: 45000 }).toBe(0);
    if (bulk) {
      for (const user of exact) expect(played['j-' + user.Name]).toEqual(new Set(['1']));
    } else {
      const added = users.jellyfin.find((u) => u.Name === 'guestapprove');
      expect(played[added!.Id]).toEqual(new Set(['2']));
    }
    expect(users.jellyfin.some((u) => u.Name === 'guestskip')).toBe(false);
  });
}
