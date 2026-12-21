import { test, expect } from '@playwright/test';
import { startCommunity } from '../tests-ts/fixtures/community';
import { walkFromEmpty } from './community-walk';

test.use({ trace: 'off', screenshot: 'off' });
test('paid onboarding from empty through the real gateway', async ({ page }, info) => {
  const fixture = await startCommunity();
  try {
    const { gateway, signIn, creates } = fixture;
    const { sloop, verified, tos } = gateway.ids;
    const owner = gateway.join('freshsailor', [verified, tos], { silent: true });
    const record = await walkFromEmpty(page, fixture, info);
    expect(gateway.messages.length).toBe(0);
    gateway.update(owner, [verified, tos, sloop]);
    await expect.poll(() => gateway.messages.length, { timeout: 15000 }).toBe(1);
    expect(await signIn(gateway.messages[0]!)).toBe('freshsailor');
    expect(gateway.messages[0]!.content.includes('https://watch.example.test')).toBe(true);
    expect(creates).toEqual(['freshsailor']);
    expect(await record('New paid member through private sign-in')).toBe(0);
  } finally {
    await fixture.close();
  }
});

test('bulk matches from empty provision new accounts and deliver the exact passwords', async ({
  page,
}, info) => {
  test.setTimeout(180000);
  const fixture = await startCommunity();
  try {
    const { gateway, signIn, creates, media } = fixture;
    const { sloop, verified, tos } = gateway.ids;
    const names = new Map<string, string>();
    media.users.emby = Array.from({ length: 89 }, (_, i) => {
      const Name = 'sailor' + String(i + 1).padStart(3, '0'),
        Id = 'emby-' + Name;
      names.set(gateway.join(Name, [sloop, verified, tos], { silent: true }), Name);
      media.played[Id] = new Set(['1', '2']);
      return {
        Id,
        Name,
        Policy: { IsAdministrator: false, IsDisabled: false, EnableAllFolders: true },
      };
    });
    const record = await walkFromEmpty(page, fixture, info);
    expect(creates.length).toBe(0);
    await page.getByRole('button', { name: 'Approve & migrate 89 matches', exact: true }).click();
    await expect.poll(() => gateway.messages.length, { timeout: 120000 }).toBe(names.size);
    expect(creates.slice().sort()).toEqual([...names.values()].sort());
    for (const message of gateway.messages) {
      const user = names.get(message.recipient);
      expect(user).toBeTruthy();
      expect(await signIn(message)).toBe(user);
      const account = media.users.jellyfin.find((u) => u.Name === user)!;
      expect(media.played[account.Id]).toEqual(new Set(['1', '2']));
      names.delete(message.recipient);
    }
    expect(names.size).toBe(0);
    expect(await record('89 Discord matches with new accounts and private sign-in')).toBe(1);
  } finally {
    await fixture.close();
  }
});

test('an Emby owner linked in Migrate qualifies through Discord without asking for credentials', async ({
  page,
}, info) => {
  const f = await startCommunity();
  try {
    const { gateway, signIn, media } = f;
    const { sloop, verified, tos } = gateway.ids;
    const owner = gateway.join('alex', [verified, tos], { silent: true });
    const record = await walkFromEmpty(page, f, info);
    await page.getByRole('button', { name: 'Edit migration for alex', exact: true }).click();
    const edit = page.getByRole('dialog', { name: 'Edit alex' });
    await edit.getByRole('button', { name: 'Link Emby only' }).click();
    await expect(edit).toHaveCount(0);
    expect(await record('Link the existing Emby owner')).toBeGreaterThan(0);
    expect(gateway.messages.length).toBe(0);
    gateway.update(owner, [verified, tos, sloop]);
    await expect.poll(() => gateway.messages.length, { timeout: 12000 }).toBe(1);
    expect(await signIn(gateway.messages[0]!)).toBe('alex');
    const account = media.users.jellyfin.find((u) => u.Name === 'alex')!;
    expect(media.played[account.Id]).toEqual(new Set(['1', '2', '3']));
    expect(await record('Paid role for an approved Emby owner')).toBe(0);
  } finally {
    await f.close();
  }
});
