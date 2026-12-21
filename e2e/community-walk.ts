import { expect, type Page, type TestInfo } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import type { Community } from '../tests-ts/fixtures/community';

// Only control kinds are captured. The counter spans pairing, login, setup and
// the work itself. Provider events enter over the private simulated gateway.
export async function walkFromEmpty(
  page: Page,
  fixture: Community,
  info: TestInfo,
  automation = true,
) {
  const { url, admin, jellyfinUrl, gateway } = fixture;
  await page.goto(url);
  const counter = await page.evaluateHandle(() => {
    const actions: string[] = [];
    let last: Element | null = null;
    document.addEventListener(
      'click',
      (e) => {
        const t = e.target as Element;
        if (t.closest('button,a,summary')) actions.push('click');
        else if (t.matches('input[type=checkbox],input[type=radio]')) actions.push('toggle');
      },
      true,
    );
    document.addEventListener(
      'change',
      (e) => {
        if (e.target instanceof HTMLSelectElement) actions.push('select');
      },
      true,
    );
    document.addEventListener('focusout', () => (last = null), true);
    document.addEventListener(
      'input',
      (e) => {
        const t = e.target as Element;
        if (t.matches('textarea,input:not([type=checkbox]):not([type=radio])') && t !== last) {
          actions.push('fill');
          last = t;
        }
      },
      true,
    );
    return actions;
  });
  let start = 0;
  const record = async (name: string) => {
    const all = await counter.jsonValue();
    const actions = all.slice(start);
    start = all.length;
    const row = {
      profile: info.project.name,
      name,
      actions,
      inputs: actions.length,
      from_empty: all.length,
    };
    console.log('WORKFLOW ' + JSON.stringify(row));
    await info.attach(name, { body: JSON.stringify(row), contentType: 'application/json' });
    return actions.length;
  };
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const field = (name: string) => page.getByLabel(name, { exact: true });
  await field('Jellyfin server URL').fill(jellyfinUrl);
  await field('Jellyfin API key').fill(admin.apiKey);
  await button('Connect Jellyfin').click();
  await page.getByLabel(/Public sign-in URL/).fill('https://watch.example.test');
  await button('Continue to sign-in').click();
  await field('Jellyfin username').fill(admin.username);
  await field('Jellyfin password').fill(admin.password);
  await button('Sign in').click();
  await expect(field('Emby server URL')).toBeVisible();
  expect(await record('Pair, set member URL and sign in')).toBe(8);
  await page.getByText('Discord · optional', { exact: true }).click();
  await field('Bot token').fill(gateway.token);
  await button('Find Discord servers').click();
  await field('Discord server').selectOption({ label: 'Synthetic Crew' });
  await field('Authorized admin role').selectOption({ label: 'Captain' });
  for (const name of ['Verified Crewmember', 'Blackbeard ToS', 'Sloop', 'Brigantine', 'Galleon']) {
    await expect(
      page.getByRole('combobox', { name: new RegExp('^' + name) }).locator('option:checked'),
    ).toHaveText(name);
  }
  if (automation)
    await page
      .getByRole('checkbox', { name: 'Create Jellyfin accounts and DM login details' })
      .check();
  await page.getByRole('checkbox', { name: 'Automatically disable expired memberships' }).check();
  await button('Connect Discord').click();
  await expect(page.getByText('Discord connected', { exact: true })).toBeVisible();
  const discord = await record('Connect Discord and configure paid roles');
  expect(discord).toBeGreaterThanOrEqual(7);
  expect(discord).toBeLessThanOrEqual(10);
  await field('Emby server URL').fill('http://emby.example.test');
  await field('Emby API key').fill(randomUUID());
  await button('Connect Emby').click();
  await field('Jellyfin template user').selectOption({ label: 'Member template' });
  await page.getByRole('checkbox', { name: /\/media\/movies/ }).check();
  await button('Continue to migration').click();
  await expect(page.getByRole('heading', { name: 'Emby users', exact: true })).toBeVisible();
  expect(await record('Connect Emby, choose defaults and open Migrate')).toBeGreaterThanOrEqual(5);
  return record;
}
